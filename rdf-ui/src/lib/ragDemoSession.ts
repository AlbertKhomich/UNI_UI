export type RagSession = {
  id: string;
  token: string;
};

export const DEMO_RAG_SESSION_TTL_SECONDS = 7 * 24 * 3600;

const worker = globalThis as typeof globalThis & {
  demoRagCache?: { session: RagSession; expires: number };
  pendingDemoSession?: Promise<RagSession>;
};

export function getDemoRagSession(): RagSession | null {
  const cache = worker.demoRagCache;
  return cache && Date.now() < cache.expires ? cache.session : null;
}

export async function ensureDemoRagSession(create: () => Promise<RagSession>): Promise<RagSession> {
  const cached = getDemoRagSession();
  if (cached) return cached;
  worker.pendingDemoSession ??= create().then(session => {
    worker.demoRagCache = { session, expires: Date.now() + (DEMO_RAG_SESSION_TTL_SECONDS - 60) * 1000 };
    return session;
  }).finally(() => { delete worker.pendingDemoSession; });
  return worker.pendingDemoSession;
}
