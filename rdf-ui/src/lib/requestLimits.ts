import { NextResponse } from "next/server";

// Share budgets across route bundles in the same Node worker.
type Budget = { used: number; active: number; reset: number };
const worker = globalThis as typeof globalThis & { requestBudgets?: Map<string, Budget> };
const budgets = worker.requestBudgets ??= new Map();

type Limit = [key: string, perMinute: number, concurrency: number];

export function reserve(...limits: Limit[]): () => void {
  const now = Date.now();
  for (const [id, budget] of budgets) {
    if (!budget.active && now >= budget.reset) budgets.delete(id);
  }

  // Check all applicable limits before charging any of them.
  const entries = limits.map(([key, perMinute, concurrency]) => {
    const budget = budgets.get(key) ?? { used: 0, active: 0, reset: now + 60_000 };
    if (now >= budget.reset) {
      budget.used = 0;
      budget.reset = now + 60_000;
    }
    if (budget.used >= perMinute || budget.active >= concurrency) {
      throw NextResponse.json({ error: "Too many requests. Try again shortly." }, { status: 429 });
    }
    return { key, budget };
  });
  for (const { key, budget } of entries) {
    budgets.set(key, budget);
    budget.used++;
    budget.active++;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const { budget } of entries) budget.active--;
  };
}

export async function limitedBody(request: Request, limit: number): Promise<Response> {
  const tooLarge = () => NextResponse.json({ error: "Request body exceeds the size limit." }, { status: 413 });
  if (Number(request.headers.get("content-length")) > limit) throw tooLarge();
  const reader = request.body?.getReader();
  const bytes = new Uint8Array(limit);
  let size = 0;
  if (reader) {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(60_000)]);
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      while (true) {
        if (signal.aborted) throw NextResponse.json({ error: "Request timed out." }, { status: 408 });
        const { done, value } = await reader.read();
        if (signal.aborted) throw NextResponse.json({ error: "Request timed out." }, { status: 408 });
        if (done) break;
        if (size + value.byteLength > limit) {
          void reader.cancel().catch(() => {});
          throw tooLarge();
        }
        bytes.set(value, size);
        size += value.byteLength;
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      reader.releaseLock();
    }
  }
  return new Response(bytes.subarray(0, size), { headers: request.headers });
}

export async function readQuestion(request: Request): Promise<string> {
  const body = await (await limitedBody(request, 32 * 1024)).json().catch(() => null);
  const question = typeof body?.question === "string" ? body.question.trim() : "";
  if (!question || question.length > 4000) {
    throw NextResponse.json({ error: "Enter a question of up to 4000 characters." }, { status: 400 });
  }
  return question;
}
