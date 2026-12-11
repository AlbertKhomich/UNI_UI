import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import HomePage from "./page";
const auth = vi.hoisted(() => ({ status: "authenticated", data: { user: { email: "user@example.com" } } }));
vi.mock("next-auth/react", () => ({ useSession: () => auth }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("@/hooks/useTheme", () => ({ useTheme: () => ({ theme: "light" }) }));
vi.mock("@/hooks/useCountryStats", () => ({ useCountryStats: () => ({ countryRowsWithColors: [] }) }));
vi.mock("@/hooks/useDescribeState", () => ({ useDescribeState: () => ({}) }));
vi.mock("@/hooks/useSearchState", () => ({ useSearchState: () => ({ items: [], knownAuthorNames: {} }) }));
vi.mock("@/components/SiteHeader", () => ({ default: () => null }));
vi.mock("@/components/CountryWidget", () => ({ default: () => null }));
vi.mock("@/components/PaperResultsList", () => ({ default: () => null }));
vi.mock("@/components/SearchControls", () => ({ default: (props: {
  aiSessionReady: boolean; aiDocumentStatus: string; onToggleAi: (enabled: boolean) => void;
}) => <><button onClick={() => props.onToggleAi(true)}>Enable AI</button><span>{props.aiSessionReady ? "ready" : "waiting"}</span><span>{props.aiDocumentStatus}</span></> }));
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); auth.status = "authenticated"; });
it("hides the status for previously indexed attachments when entering AI mode", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(
    url.endsWith("/documents") ? [{ id: "doc-1", status: "indexed" }] : { ready: true }
  )));
  await act(async () => { render(<HomePage />); });
  await act(async () => { screen.getByText("Enable AI").click(); });
  expect(screen.getByText("ready")).toBeInTheDocument();
  expect(screen.queryByText("indexed")).toBeNull();
});
it("dismisses the indexed status three seconds after indexing finishes", async () => {
  vi.useFakeTimers();
  let status = "embedding";
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(
    url.endsWith("/documents") ? [{ id: "doc-1", status }] : { ready: true }
  )));
  await act(async () => { render(<HomePage />); });
  await act(async () => { screen.getByText("Enable AI").click(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(screen.getByText("embedding")).toBeInTheDocument();
  status = "indexed";
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await act(async () => { await vi.advanceTimersByTimeAsync(2999); });
  expect(screen.getByText("indexed")).toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(screen.queryByText("indexed")).toBeNull();
});
it("waits for demo initialization after logout", async () => {
  let finishDemo!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    if (url.endsWith("/documents")) return Promise.resolve(Response.json([]));
    if (auth.status === "unauthenticated") return new Promise<Response>((resolve) => { finishDemo = resolve; });
    return Promise.resolve(Response.json({ ready: true }));
  }));
  const { rerender } = render(<HomePage />);
  await waitFor(() => expect(screen.getByText("ready")).toBeInTheDocument());
  act(() => screen.getByText("Enable AI").click());
  await waitFor(() => expect(screen.getByText("ready")).toBeInTheDocument());
  auth.status = "unauthenticated";
  rerender(<HomePage />);
  expect(screen.getByText("waiting")).toBeInTheDocument();
  await act(async () => { finishDemo(Response.json({ ready: true })); });
  await waitFor(() => expect(screen.getByText("ready")).toBeInTheDocument());
});
