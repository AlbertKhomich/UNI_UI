import { NextResponse } from "next/server";
import { proxyRagResponse, ragUrl, requireUserRagSession } from "@/app/api/rag/_lib";

export async function DELETE(_request: Request, context: { params: Promise<{ documentId: string }> }) {
  try {
    const session = await requireUserRagSession();
    const { documentId } = await context.params;
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(documentId)) {
      return NextResponse.json({ error: "Invalid document ID." }, { status: 400 });
    }
    const response = await fetch(ragUrl(`/sessions/${encodeURIComponent(session.id)}/documents/${documentId}`), {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session.token}` },
    });
    if (response.ok) return new NextResponse(null, { status: 204 });
    return proxyRagResponse(response, "Failed to delete attachment");
  } catch (error: unknown) {
    if (error instanceof NextResponse) return error;
    const message = error instanceof Error ? error.message : "Failed to delete attachment";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
