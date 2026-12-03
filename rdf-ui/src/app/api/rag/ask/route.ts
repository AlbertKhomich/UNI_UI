import { reserve, readQuestion } from "@/lib/requestLimits";
import { NextResponse } from "next/server";
import { proxyRagResponse, ragUrl, requireRagSessionForRequest } from "@/app/api/rag/_lib";

export const maxDuration = 600;

export async function POST(request: Request) {
  let release: (() => void) | undefined;
  try {
    const session = await requireRagSessionForRequest();
    release = reserve([`query:${session.owner}`, 20, 3], ["query", 120, 12]);
    const question = await readQuestion(request);

    const response = await fetch(ragUrl(`/sessions/${encodeURIComponent(session.id)}/queries`), {
      method: "POST",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(600_000)]),
      headers: {
        Authorization: `Bearer ${session.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ question, uris: [] }),
    });

    return await proxyRagResponse(response, "Failed to ask RAG session");
  } catch (error: unknown) {
    if (error instanceof NextResponse) return error;
    const message = error instanceof Error ? error.message : "Failed to ask RAG session";
    return NextResponse.json({ error: message }, { status: 500 });
  } finally {
    release?.();
  }
}
