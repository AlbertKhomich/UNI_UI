import { reserve, limitedBody } from "@/lib/requestLimits";
import { NextResponse } from "next/server";
import { ensureUserRagSession, proxyRagResponse, ragUrl } from "@/app/api/rag/_lib";

export async function POST(request: Request) {
  let release: (() => void) | undefined;
  try {
    const session = await ensureUserRagSession();
    release = reserve([`upload:${session.owner}`, 6, 1], ["upload", 30, 4]);
    const incoming = await (await limitedBody(request, 16 * 1024 * 1024)).formData();
    const files = incoming.getAll("files").filter((value): value is File => value instanceof File);

    if (files.length === 0) {
      return NextResponse.json({ error: "Choose at least one document to upload." }, { status: 400 });
    }

    if (files.length > 5) {
      return NextResponse.json({ error: "Upload up to five files at a time." }, { status: 413 });
    }

    const form = new FormData();
    for (const file of files) form.append("files", file, file.name);

    const response = await fetch(ragUrl(`/sessions/${encodeURIComponent(session.id)}/documents`), {
      method: "POST",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(600_000)]),
      headers: {
        Authorization: `Bearer ${session.token}`,
      },
      body: form,
    });

    return await proxyRagResponse(response, "Failed to upload document");
  } catch (error: unknown) {
    if (error instanceof NextResponse) return error;
    const message = error instanceof Error ? error.message : "Failed to upload document";
    return NextResponse.json({ error: message }, { status: 500 });
  } finally {
    release?.();
  }
}
