import { reserve, readQuestion } from "@/lib/requestLimits";
import { NextResponse } from "next/server";
import WebSocket from "ws";
import { ragUrl, requireRagSessionForRequest } from "@/app/api/rag/_lib";

export const maxDuration = 600;
export const runtime = "nodejs";

function toWebSocketUrl(path: string): string {
  const url = new URL(ragUrl(path));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

function encodeEvent(event: unknown): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(event)}\n`);
}

export async function POST(request: Request) {
  let release: (() => void) | undefined;
  try {
    const session = await requireRagSessionForRequest();
    release = reserve([`query:${session.owner}`, 20, 3], ["query", 120, 12]);
    const question = await readQuestion(request);

    let canceled = false;
    let abort: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          clearTimeout(timer);
          if (abort) request.signal.removeEventListener("abort", abort);
          release?.();
          if (!canceled) controller.close();
        };
        const send = (event: unknown) => {
          if (!closed) controller.enqueue(encodeEvent(event));
        };
        const socket = new WebSocket(toWebSocketUrl(`/ws/sessions/${encodeURIComponent(session.id)}/queries`), {
          headers: { Authorization: `Bearer ${session.token}` },
        });

        abort = () => {
          socket.terminate();
          close();
        };
        const timer = setTimeout(abort, 600_000);
        request.signal.addEventListener("abort", abort, { once: true });

        socket.on("open", () => {
          socket.send(JSON.stringify({ question, uris: [] }));
        });

        socket.on("message", (data) => {
          const text = data.toString();
          try {
            const event = JSON.parse(text);
            send(event);
            if (event?.type === "done" || event?.type === "error") {
              socket.close();
              close();
            }
          } catch {
            send({ type: "token", text });
          }
        });

        socket.on("error", (error) => {
          send({ type: "error", error: error.message || "Failed to ask RAG session" });
          close();
        });

        socket.on("close", close);
        if (request.signal.aborted) abort();
      },
      cancel() {
        canceled = true;
        abort?.();
      },
    });

    return new Response(stream, {
      headers: {
        "Cache-Control": "no-cache, no-transform",
        "Content-Type": "application/x-ndjson; charset=utf-8",
      },
    });
  } catch (error: unknown) {
    release?.();
    if (error instanceof NextResponse) return error;
    const message = error instanceof Error ? error.message : "Failed to ask RAG session";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
