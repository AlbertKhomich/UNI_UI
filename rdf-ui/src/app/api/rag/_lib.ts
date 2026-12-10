import { reserve } from "@/lib/requestLimits";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getDemoRagSession, ensureDemoRagSession, DEMO_RAG_SESSION_TTL_SECONDS, type RagSession } from "@/lib/ragDemoSession";

const RAG_BASE_URL = process.env.RAG_BASE_URL ?? "https://rag.trr318.dice-research.org";

type JsonRecord = Record<string, unknown>;
type CurrentUser = {
  id: string;
  ragSessionId: string | null;
  ragSessionToken: string | null;
};

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown, keys: string[]): string {
  if (!isRecord(value)) return "";
  for (const key of keys) {
    const next = value[key];
    if (typeof next === "string" && next.trim()) return next.trim();
  }
  return "";
}

async function readJsonResponse(response: Response): Promise<unknown> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) return response.json();
  return { text: await response.text() };
}

async function toProxyError(response: Response, fallback: string): Promise<NextResponse> {
  let payload: unknown = null;
  try {
    payload = await readJsonResponse(response);
  } catch {
    payload = null;
  }

  const message = isRecord(payload) && typeof payload.error === "string"
    ? payload.error
    : `${fallback} (HTTP ${response.status})`;

  return NextResponse.json({ error: message, upstream: payload }, { status: response.status });
}

async function getCurrentUser(): Promise<CurrentUser | null> {
  const authSession = await getServerSession(authOptions);
  const email = authSession?.user?.email?.trim().toLowerCase();

  if (!email) return null;

  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      id: true,
      ragSessionId: true,
      ragSessionToken: true,
    },
  });

  if (!user) {
    throw NextResponse.json({ error: "Authenticated user no longer exists." }, { status: 401 });
  }

  return user;
}

async function requireCurrentUser(): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (user) return user;

  throw NextResponse.json({ error: "Authentication is required." }, { status: 401 });
}

function storedRagSession(user: {
  ragSessionId: string | null;
  ragSessionToken: string | null;
}): RagSession | null {
  if (!user.ragSessionId || !user.ragSessionToken) return null;
  return { id: user.ragSessionId, token: user.ragSessionToken };
}

const USER_RAG_SESSION_TTL_SECONDS = 100 * 365 * 24 * 3600;

async function createRagSession(ttlSeconds: number): Promise<RagSession> {
  const issuerToken = process.env["X-ISSUER-TOKEN"]?.trim();
  if (!issuerToken) {
    throw new Error("X-ISSUER-TOKEN is not configured.");
  }

  const response = await fetch(`${RAG_BASE_URL}/sessions`, {
    method: "POST",
    signal: AbortSignal.timeout(5000),
    headers: {
      "Content-Type": "application/json",
      "X-Issuer-Token": issuerToken,
    },
    body: JSON.stringify({
      config: {
        ttl_seconds: ttlSeconds,
        sparql_endpoint: "http://127.0.0.1:9084/sparql",
        embedding: { device: "cpu" },
      },
    }),
  });

  if (!response.ok) throw await toProxyError(response, "Failed to create RAG session");

  const payload = await readJsonResponse(response);
  const id = readString(payload, ["id", "session_id", "sessionId"]);
  const token = readString(payload, ["token", "access_token", "accessToken"]);

  if (!id || !token) {
    throw NextResponse.json(
      { error: "RAG session response did not include an id and token.", upstream: payload },
      { status: 502 },
    );
  }

  const issuerExpiry = Date.parse(readString(payload, ["expires_at", "expiresAt"]));
  if (Number.isFinite(issuerExpiry)) {
    console.info("RAG session created. Expires at", new Date(issuerExpiry).toISOString());
  } else {
    const estimatedExpiry = new Date(Date.now() + ttlSeconds * 1000);
    console.info("RAG session created. Estimated expiry from requested TTL", estimatedExpiry.toISOString());
  }
  return { id, token };
}

async function updateSession(user: CurrentUser, action: "ensure" | "refresh" | "reset"): Promise<RagSession> {
  const cached = storedRagSession(user);
  if (action === "ensure" && cached) return cached;

  const release = reserve([`session:${user.id}`, 20, 4]);
  try {
    return await prisma.$transaction(async tx => {
      const [locked] = await tx.$queryRaw<CurrentUser[]>`
        SELECT "id", "ragSessionId", "ragSessionToken" FROM "User" WHERE "id" = ${user.id} FOR UPDATE
      `;
      if (!locked) throw NextResponse.json({ error: "Unknown account." }, { status: 401 });
      const current = storedRagSession(locked);
      if (current) {
        if (action === "ensure") return current;
        const path = ragUrl(`/sessions/${encodeURIComponent(current.id)}`);
        const headers = { Authorization: `Bearer ${current.token}` };
        if (action === "refresh") {
          const status = await fetch(`${path}/documents`, { headers, cache: "no-store", signal: AbortSignal.timeout(5000) });
          if (status.ok) {
            await status.body?.cancel();
            return current;
          }
          if (![404, 410].includes(status.status)) throw await toProxyError(status, "Failed to verify session");
        } else {
          const deleted = await fetch(path, { method: "DELETE", headers, signal: AbortSignal.timeout(5000) });
          if (!deleted.ok && ![404, 410].includes(deleted.status)) throw await toProxyError(deleted, "Failed to clear session");
        }
      }

      const created = await createRagSession(USER_RAG_SESSION_TTL_SECONDS);
      try {
        await tx.user.update({
          where: { id: user.id },
          data: { ragSessionId: created.id, ragSessionToken: created.token },
        });
      } catch (error) {
        // Issuance happened outside Postgres. Undo it if the write failed.
        await fetch(ragUrl(`/sessions/${encodeURIComponent(created.id)}`), {
          method: "DELETE", headers: { Authorization: `Bearer ${created.token}` },
          signal: AbortSignal.timeout(5000),
        }).catch(() => undefined);
        throw error;
      }
      return created;
    }, { timeout: 20_000 });
  } finally {
    release();
  }
}

export async function ensureUserRagSession() {
  const user = await requireCurrentUser();
  return { ...await updateSession(user, "ensure"), owner: user.id };
}

export async function refreshUserRagSession(): Promise<RagSession> {
  return updateSession(await requireCurrentUser(), "refresh");
}

export async function requireUserRagSession(): Promise<RagSession> {
  const user = await requireCurrentUser();
  const session = storedRagSession(user);
  if (session) return session;

  throw NextResponse.json({ error: "No RAG session has been created for this user yet." }, { status: 409 });
}

export async function resetUserRagSession(): Promise<RagSession> {
  return updateSession(await requireCurrentUser(), "reset");
}

export async function ensureRagSessionForRequest(): Promise<RagSession> {
  const user = await getCurrentUser();
  if (user) return updateSession(user, "refresh");
  return ensureDemoRagSession(() => createRagSession(DEMO_RAG_SESSION_TTL_SECONDS));
}

export async function requireRagSessionForRequest() {
  const user = await getCurrentUser();
  if (user) {
    const session = storedRagSession(user);
    if (session) return { ...session, owner: user.id };
    throw NextResponse.json(
      { error: "No RAG session has been created for this user yet." },
      { status: 409 },
    );
  }

  const demoSession = getDemoRagSession();
  if (demoSession) return { ...demoSession, owner: "guest" };
  throw NextResponse.json({ error: "No demo RAG session has been created yet." }, { status: 409 });
}

export async function proxyRagResponse(response: Response, fallback: string): Promise<NextResponse> {
  if (!response.ok) return toProxyError(response, fallback);
  const payload = await readJsonResponse(response);
  return NextResponse.json(payload);
}

export function ragUrl(path: string): string {
  return `${RAG_BASE_URL}${path}`;
}
