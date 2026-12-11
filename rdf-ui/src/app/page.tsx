"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import DescribeResultPanel from "@/components/DescribeResultPanel";
import DiceFooter from "@/components/DiceFooter";
import PageContainer from "@/components/PageContainer";
import PaperResultsList from "@/components/PaperResultsList";
import SearchControls from "@/components/SearchControls";
import SiteHeader from "@/components/SiteHeader";
import UsersByCountryWidget from "@/components/CountryWidget";
import { useDescribeState } from "@/hooks/useDescribeState";
import { useCountryStats } from "@/hooks/useCountryStats";
import { useDebounce } from "@/hooks/useDebounce";
import { useSearchState } from "@/hooks/useSearchState";
import { useTheme } from "@/hooks/useTheme";
import { uploadErrorMessage } from "@/lib/uploadError";
import { RagSessionUnavailableError, RagUploadError, RagRateLimitError, RagStreamError, withRagSessionRetry } from "@/lib/ragRetry";
import {
  canonicalizeUpbkgIri,
  extractDirectAuthorIri,
  getKnownAuthorNameByIriVariants,
  initialDescribeIriFromLocation,
  initialQueryFromLocation,
  toSearchQueryFromIri,
} from "@/lib/query";

export { initialDescribeIriFromLocation, initialQueryFromLocation, toSearchQueryFromIri };

type SearchYearRange = [string, string];
type RagDocumentStatus = "idle" | "uploading" | "pending" | "parsing" | "chunking" | "embedding" | "indexed" | "failed";
type RagSessionStatus = "unavailable" | "idle" | "loading" | "ready" | "error";
type RagSource = {
  chunk_id?: string;
  href?: string;
  label?: string;
  document_id?: string;
  filename?: string;
  page?: number;
};
type RagStreamEvent = {
  type?: unknown;
  text?: unknown;
  error?: unknown;
  description?: unknown;
  message?: unknown;
  detail?: unknown;
  citations?: unknown;
  sources?: unknown;
};

function toPossessive(name: string): string {
  const n = name.trim();
  if (!n) return "Author's";
  if (/[sS]$/.test(n)) return `${n}'`;
  return `${n}'s`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function documentItems(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!isRecord(payload)) return [];
  if (Array.isArray(payload.documents)) return payload.documents;
  return Array.isArray(payload.items) ? payload.items : [];
}

function readAttachments(payload: unknown) {
  return documentItems(payload).map((item) => {
    const size = readOptionalNumber(item, ["size", "size_bytes"]);
    return {
      id: readOptionalString(item, ["id", "document_id"]) ?? null,
      filename: readOptionalString(item, ["filename", "file_name", "name"]) ?? "Unnamed file",
      size: size !== undefined && Number.isSafeInteger(size) && size >= 0 ? size : null,
    };
  });
}

function collectDocumentStatuses(payload: unknown): string[] {
  if (isRecord(payload) && typeof payload.status === "string") return [payload.status.toLowerCase()];
  return documentItems(payload)
    .map((item) => (isRecord(item) && typeof item.status === "string" ? item.status.toLowerCase() : ""))
    .filter(Boolean);
}

function summarizeDocumentStatus(statuses: string[]): RagDocumentStatus {
  if (statuses.length === 0) return "idle";
  if (statuses.includes("failed")) return "failed";
  if (statuses.length > 0 && statuses.every((status) => status === "indexed")) return "indexed";
  if (statuses.includes("embedding")) return "embedding";
  if (statuses.includes("chunking")) return "chunking";
  if (statuses.includes("parsing")) return "parsing";
  if (statuses.includes("pending")) return "pending";
  return "pending";
}

function isRagAttachmentInFlight(status: RagDocumentStatus): boolean {
  return ["uploading", "pending", "parsing", "chunking", "embedding"].includes(status);
}

function readOptionalString(value: unknown, keys: string[]): string | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    const next = value[key];
    if (typeof next === "string" && next.trim()) return next.trim();
  }
  return undefined;
}

function readOptionalNumber(value: unknown, keys: string[]): number | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    const next = value[key];
    if (typeof next === "number") return next;
  }
  return undefined;
}

function readDocumentSource(source: unknown): RagSource[] {
  if (!isRecord(source)) return [];

  const chunkId = readOptionalString(source, ["chunk_id", "chunkId", "id"]);
  const documentId = readOptionalString(source, ["document_id", "documentId", "document"]);
  if (!chunkId || !documentId) return [];

  return [{
    chunk_id: chunkId,
    document_id: documentId,
    filename: readOptionalString(source, ["filename", "file_name", "fileName"]),
    page: readOptionalNumber(source, ["page", "page_number", "pageNumber"]),
  }];
}

function readSources(payload: unknown): RagSource[] {
  if (!isRecord(payload)) return [];

  const citations = isRecord(payload.citations) ? payload.citations : null;
  const documentSources = [
    ...(Array.isArray(payload.sources) ? payload.sources.flatMap(readDocumentSource) : []),
    ...(citations && Array.isArray(citations.chunks) ? citations.chunks.flatMap(readDocumentSource) : []),
  ];
  const entities = citations && Array.isArray(citations.entities)
    ? citations.entities.filter((entity): entity is string => typeof entity === "string" && entity.trim().length > 0)
    : [];
  const triples = citations && typeof citations.triples === "number" ? citations.triples : 0;
  const graphSources: RagSource[] = [];

  if (triples > 0) graphSources.push({ label: `Triples (${triples})` });
  if (entities.length > 0) {
    graphSources.push({
      href: entities.length === 1 ? entities[0] : undefined,
      label: entities.length === 1 ? "Entity" : `Entities (${entities.length})`,
    });
  }

  return [...documentSources, ...graphSources];
}

async function readApiJson(response: Response, fallback: string): Promise<unknown> {
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message = isRecord(payload) && typeof payload.error === "string" ? payload.error : fallback;
    if (response.status === 429) throw new RagRateLimitError(message);
    throw new Error(message);
  }
  return payload;
}

async function readRagStream(response: Response, onEvent: (event: RagStreamEvent) => void): Promise<void> {
  if (!response.ok) {
    await readApiJson(response, "Failed to ask RAG session");
    return;
  }

  if (!response.body) throw new Error("RAG stream response did not include a body.");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let hasAnswerText = false;
  const handleEvent = (event: RagStreamEvent): boolean => {
    if (event.type === "token" && typeof event.text === "string" && event.text.length > 0) hasAnswerText = true;
    onEvent(event);
    if (event.type === "error") {
      throw new RagStreamError(
        typeof event.error === "string" ? event.error : "Failed to ask RAG session",
        hasAnswerText,
        readOptionalString(event, ["description", "message", "detail"]),
      );
    }
    return event.type === "done";
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as RagStreamEvent;
        if (handleEvent(event)) {
          await reader.cancel().catch(() => undefined);
          return;
        }
      }

      if (done) break;
    }

    if (buffer.trim()) {
      const event = JSON.parse(buffer) as RagStreamEvent;
      if (handleEvent(event)) return;
    }
    throw new Error("RAG stream ended before the answer was complete.");
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
async function copyShareUrl(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Fall back for browsers that expose the API but deny it outside a secure context.
    }
  }

  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("Clipboard copy failed");
}

export default function HomePage() {
  const router = useRouter();
  const { data: authSession, status: authStatus } = useSession();
  const ragOwner = authStatus === "loading" ? null : authStatus === "authenticated"
    ? `user:${authSession?.user?.email ?? ""}` : "demo";
  const [q, setQ] = useState("");
  const [trr318Enabled, setTrr318Enabled] = useState(false);
  const [yearRange, setYearRange] = useState<SearchYearRange>(["", ""]);
  const [describeIri, setDescribeIri] = useState<string | null>(null);
  const [aiEnabled, setAiEnabled] = useState(false);
  const [aiDocumentStatus, setAiDocumentStatus] = useState<RagDocumentStatus>("idle");
  const [aiAnswer, setAiAnswer] = useState("");
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [clearingAttachments, setClearingAttachments] = useState(false);
  const [deletingAttachment, setDeletingAttachment] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<ReturnType<typeof readAttachments>>([]);
  const documentRequests = useRef({ started: 0, applied: 0 });
  const [aiSources, setAiSources] = useState<RagSource[]>([]);
  const [ragSessionStatus, setRagSessionStatus] = useState<RagSessionStatus>("idle");
  const dq = useDebounce(aiEnabled ? "" : q, 400);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const ragInitializationRef = useRef<{ owner: string; controller: AbortController } | null>(null);
  const [readyRagOwner, setReadyRagOwner] = useState<string | null>(null);
  const aiSessionReady = ragOwner !== null && readyRagOwner === ragOwner && ragSessionStatus === "ready";

  const { isDark, setTheme, theme } = useTheme();
  const {
    countryErr,
    countryLoading,
    countryRowsWithColors,
    totalPapers,
  } = useCountryStats(theme);

  const activeAuthorIri = useMemo(() => {
    const iri = extractDirectAuthorIri(q);
    return iri ? canonicalizeUpbkgIri(iri) : null;
  }, [q]);

  const debouncedAuthorIri = useMemo(() => {
    const iri = extractDirectAuthorIri(dq);
    return iri ? canonicalizeUpbkgIri(iri) : null;
  }, [dq]);

  const yearFrom = yearRange[0].length === 4 ? yearRange[0] : "";
  const yearTo = yearRange[1].length === 4 ? yearRange[1] : "";

  const {
    canSearch,
    details,
    detailsErr,
    detailsLoading,
    err,
    hasMore,
    items,
    knownAuthorNames,
    loadMoreRef,
    loading,
    loadingMore,
    openIds,
    rememberAuthorName,
    searchTotal,
    togglePaperOpen,
  } = useSearchState({
    debouncedQuery: dq,
    debouncedAuthorIri,
    yearFrom,
    yearTo,
    trr318Enabled: !aiEnabled && trr318Enabled,
  });
  const {
    body: describeBody,
    contentType: describeContentType,
    error: describeError,
    loading: describeLoading,
    parseError: describeParseError,
    prefixes: describePrefixes,
    quads: describeQuads,
  } = useDescribeState({ iri: describeIri });

  const activeAuthorName = useMemo(
    () => (activeAuthorIri ? getKnownAuthorNameByIriVariants(knownAuthorNames, activeAuthorIri) : ""),
    [activeAuthorIri, knownAuthorNames],
  );

  const headingText = aiEnabled
    ? "What would you like to know?"
    : activeAuthorIri && activeAuthorName
      ? `${toPossessive(activeAuthorName)} Papers | Total: ${searchTotal}`
      : "Papers";

  const subtleTextClass = isDark ? "text-gray-400" : "text-gray-500";
  const searchInputClass = isDark
    ? "w-full rounded-xl border border-gray-500 bg-transparent px-3 py-3 text-base outline-none focus:border-gray-300"
    : "w-full rounded-xl border border-gray-300 bg-transparent px-3 py-3 text-base outline-none focus:border-gray-500";
  const prefixButtonClass = isDark
    ? "rounded-xl border border-gray-500 bg-transparent px-3 py-1.5 text-sm transition-colors hover:bg-gray-800"
    : "rounded-xl border border-gray-300 bg-transparent px-3 py-1.5 text-sm transition-colors hover:bg-gray-100";
  const detailsClass = isDark
    ? "mt-3 border-t border-gray-600 pt-3 text-sm text-gray-300"
    : "mt-3 border-t border-gray-200 pt-3 text-sm text-gray-700";

  useEffect(() => {
    const nextQ = initialQueryFromLocation(window.location);
    const nextDescribeIri = initialDescribeIriFromLocation(window.location);
    if (!nextQ && !nextDescribeIri) return;
    const rafId = window.requestAnimationFrame(() => {
      setQ(nextQ);
      setDescribeIri(nextDescribeIri);
    });
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  function handleQueryChange(nextQuery: string): void {
    setDescribeIri(null);
    if (aiEnabled) setAiError(null);
    setQ(nextQuery);
  }

  function focusSearchInput(cursorPos: number): void {
    requestAnimationFrame(() => {
      const element = searchInputRef.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(cursorPos, cursorPos);
    });
  }

  function applySearchPrefix(prefix: "a:" | "y:" | "aff:" | "c:"): void {
    const current = q.trimEnd();
    const separator = current.length > 0 ? " " : "";
    const next = `${current}${separator}${prefix} `;
    setDescribeIri(null);
    setQ(next);
    focusSearchInput(next.length);
  }

  function handleCountryClick(countryCode: string): void {
    const code = (countryCode || "").trim().toUpperCase();
    if (!code) return;
    const next = `c: ${code}`;
    setDescribeIri(null);
    setQ(next);
    focusSearchInput(next.length);
  }

  function handleAuthorSelect(authorIri: string, authorName: string): void {
    rememberAuthorName(authorIri, authorName);
    setDescribeIri(null);
    setQ(`a: ${authorIri}`);
  }

  const checkSessionResponse = useCallback((response: Response) => {
    if (response.status !== 410 || authStatus !== "authenticated") return;
    if (ragInitializationRef.current?.owner !== ragOwner) return;
    setRagSessionStatus("unavailable");
    throw new RagSessionUnavailableError("The RAG service reports that your session is unavailable (410). Retry to keep using it, or start a new session to clear its attachments.");
  }, [authStatus, ragOwner]);

  const pollDocumentStatus = useCallback(async (): Promise<void> => {
    const initialization = ragInitializationRef.current;
    if (!initialization || initialization.owner !== ragOwner || initialization.controller.signal.aborted) return;
    const request = ++documentRequests.current.started;
    const response = await fetch("/api/rag/documents");
    if (initialization.controller.signal.aborted || request < documentRequests.current.applied) return;
    checkSessionResponse(response);
    const payload = await readApiJson(response, "Failed to load document status");
    if (initialization.controller.signal.aborted || request < documentRequests.current.applied) return;
    documentRequests.current.applied = request;
    const statuses = collectDocumentStatuses(payload);
    setAttachments(readAttachments(payload));
    const status = summarizeDocumentStatus(statuses);
    setAiDocumentStatus(previous => {
      if (status !== "indexed" || isRagAttachmentInFlight(previous)) return status;
      return previous === "indexed" ? "indexed" : "idle";
    });
  }, [ragOwner, checkSessionResponse]);

  const initializeRagSession = useCallback(async (): Promise<void> => {
    if (ragOwner === null) return;
    const previous = ragInitializationRef.current;
    if (previous?.owner === ragOwner && !previous.controller.signal.aborted) return;
    previous?.controller.abort();
    const controller = new AbortController();
    ragInitializationRef.current = { owner: ragOwner, controller };
    const { signal } = controller;
    setReadyRagOwner(null);
    setRagSessionStatus("loading");
    setAiError(null);
    setAiAnswer("");
    setAiSources([]);
    setAttachments([]);
    setAiDocumentStatus("idle");

    try {
      const response = await fetch("/api/rag/session", { method: "POST", signal });
      if (signal.aborted) return;
      checkSessionResponse(response);
      await readApiJson(response, "Failed to prepare your RAG session");
      if (signal.aborted) return;
      const documents = await fetch("/api/rag/documents", { signal });
      if (signal.aborted) return;
      checkSessionResponse(documents);
      const payload = await readApiJson(documents, "Failed to load document status");
      if (signal.aborted) return;
      const statuses = collectDocumentStatuses(payload);
      setAttachments(readAttachments(payload));
      const status = summarizeDocumentStatus(statuses);
      setAiDocumentStatus(status === "indexed" ? "idle" : status);
      setReadyRagOwner(ragOwner);
      setRagSessionStatus("ready");
    } catch (error: unknown) {
      if (signal.aborted) return;
      ragInitializationRef.current = null;
      setRagSessionStatus(error instanceof RagSessionUnavailableError ? "unavailable" : "error");
      setAiError(error instanceof Error ? error.message : "Failed to prepare your RAG session");
    }
  }, [ragOwner, checkSessionResponse]);

  useEffect(() => {
    if (authStatus === "authenticated" || (authStatus === "unauthenticated" && aiEnabled)) {
      void initializeRagSession();
    }
    return () => ragInitializationRef.current?.controller.abort();
  }, [aiEnabled, authStatus, initializeRagSession]);

  function handleToggleAi(enabled: boolean): void {
    setAiEnabled(enabled);
    setDescribeIri(null);
    setQ("");
    setYearRange(["", ""]);
    setAiAnswer("");
    setAiError(null);
    setAiSources([]);

  }

  async function refreshRagSession(): Promise<void> {
    const response = await fetch("/api/rag/session", { method: "PATCH" });
    checkSessionResponse(response);
    await readApiJson(response, "Failed to refresh your RAG session");
    setRagSessionStatus("ready");
    await pollDocumentStatus();
    setAiSources([]);
  }

  async function handleUploadDocument(files: File[]): Promise<void> {
    if (authStatus !== "authenticated") {
      router.replace("/login");
      return;
    }

    if (!aiSessionReady) {
      await initializeRagSession();
      return;
    }

    setAiLoading(true);
    setAiError(null);
    setAiDocumentStatus("uploading");

    try {
      await withRagSessionRetry(authStatus === "authenticated", async () => {
        setAiDocumentStatus("uploading");
        const form = new FormData();
        for (const file of files) form.append("files", file, file.name);
        const response = await fetch("/api/rag/upload", {
          method: "POST",
          body: form,
        });
        checkSessionResponse(response);
        if (!response.ok) {
          const contentType = response.headers.get("content-type") ?? "";
          const payload = contentType.includes("json")
            ? await response.json().catch(() => null)
            : contentType.includes("text/plain") ? await response.text() : null;
          const message = uploadErrorMessage(response.status, payload);
          if ([401, 404, 409, 410].includes(response.status)) throw new Error(message);
          throw new RagUploadError(message);
        }
      }, refreshRagSession);
      await pollDocumentStatus();
    } catch (error: unknown) {
      setAiDocumentStatus("failed");
      setAiError(error instanceof Error ? error.message : "Failed to upload document");
    } finally {
      setAiLoading(false);
    }
  }

  function handleRequestUpload(): void {
    if (authStatus === "unauthenticated") {
      router.replace("/login");
      return;
    }

    if (authStatus === "authenticated" && ragSessionStatus === "error") {
      void initializeRagSession();
    }
  }

  async function handleDeleteAttachment(id: string): Promise<void> {
    const signal = ragInitializationRef.current?.controller.signal;
    if (authStatus !== "authenticated" || !aiSessionReady || !signal || clearingAttachments || deletingAttachment) return;

    setDeletingAttachment(id);
    setAiError(null);
    try {
      const response = await fetch(`/api/rag/documents/${encodeURIComponent(id)}`, { method: "DELETE", signal });
      if (signal.aborted) return;
      checkSessionResponse(response);
      if (!response.ok) await readApiJson(response, "Failed to delete attachment");
      if (signal.aborted) return;
      documentRequests.current.applied = ++documentRequests.current.started;
      setAttachments(current => current.filter(attachment => attachment.id !== id));
      await pollDocumentStatus();
    } catch (error: unknown) {
      if (!signal.aborted) setAiError(error instanceof Error ? error.message : "Failed to delete attachment");
    } finally {
      setDeletingAttachment(null);
    }
  }

  async function handleClearAttachments(): Promise<void> {
    if (authStatus !== "authenticated" || clearingAttachments) return;

    setClearingAttachments(true);
    setAiError(null);

    try {
      const response = await fetch("/api/rag/session", { method: "DELETE" });
      await readApiJson(response, "Failed to clear attachments");
      documentRequests.current.applied = ++documentRequests.current.started;
      setAttachments([]);
      setAiDocumentStatus("idle");
      setAiAnswer("");
      setAiSources([]);
      if (ragSessionStatus === "unavailable") {
        ragInitializationRef.current?.controller.abort();
        await initializeRagSession();
      } else {
        setRagSessionStatus("ready");
      }
    } catch (error: unknown) {
      setAiError(error instanceof Error ? error.message : "Failed to clear attachments");
    } finally {
      setClearingAttachments(false);
    }
  }

  async function handleAskAi(): Promise<void> {
    const question = q.trim();
    if (!question || !aiSessionReady || clearingAttachments || aiLoading || isRagAttachmentInFlight(aiDocumentStatus)) return;

    setAiLoading(true);
    setAiError(null);
    setAiAnswer("");
    setAiSources([]);

    try {
      await withRagSessionRetry(authStatus === "authenticated", async () => {
        setAiAnswer("");
        setAiSources([]);
        const response = await fetch("/api/rag/ask-stream", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question }),
        });
        checkSessionResponse(response);
        await readRagStream(response, (event) => {
          if (event.type === "token" && typeof event.text === "string") {
            setAiAnswer((answer) => `${answer}${event.text}`);
          }
          if (event.type === "done") {
            setAiSources(readSources(event));
          }
        });
      }, refreshRagSession);
    } catch (error: unknown) {
      setAiError(error instanceof Error ? error.message : "Failed to ask RAG session");
    } finally {
      setAiLoading(false);
    }
  }

  useEffect(() => {
    if (aiDocumentStatus !== "indexed") return;

    const timeoutId = window.setTimeout(() => {
      setAiDocumentStatus(status => status === "indexed" ? "idle" : status);
    }, 3000);
    return () => window.clearTimeout(timeoutId);
  }, [aiDocumentStatus]);

  useEffect(() => {
    if (!aiEnabled || aiDocumentStatus === "uploading" || !isRagAttachmentInFlight(aiDocumentStatus)) {
      return;
    }

    const intervalId = window.setInterval(() => {
      void pollDocumentStatus().catch((error: unknown) => {
        setAiDocumentStatus("failed");
        setAiError(error instanceof Error ? error.message : "Failed to load document status");
      });
    }, 1000);

    return () => window.clearInterval(intervalId);
  }, [aiDocumentStatus, aiEnabled, pollDocumentStatus]);

  async function handleSharePaper(title: string): Promise<void> {
    const url = new URL("/share", window.location.origin);
    url.searchParams.set("q", title);
    await copyShareUrl(url.toString());
  }

  async function handleCopyAiAnswer(): Promise<void> {
    await copyShareUrl(aiAnswer);
  }

  return (
    <PageContainer className="flex min-h-screen flex-col">
      <SiteHeader
        className="mb-4"
        isDark={isDark}
        onToggleTheme={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
      />

      <div className="mb-6">
        {countryErr ? (
          <div className="mb-3 text-sm text-red-600">{countryErr}</div>
        ) : null}

        <UsersByCountryWidget
          loading={countryLoading}
          rows={countryRowsWithColors}
          theme={theme}
          totalOverride={totalPapers}
          onCountryClick={handleCountryClick}
        />
      </div>

      <h1 className="mb-3 text-[26px] font-semibold">{headingText}</h1>

      <SearchControls
        aiAnswer={aiAnswer}
        clearingAttachments={clearingAttachments}
        aiDocumentStatus={aiDocumentStatus === "idle" ? "" : aiDocumentStatus}
        aiEnabled={aiEnabled}
        aiError={aiError}
        aiLoading={aiLoading}
        aiSessionReady={aiSessionReady}
        onRetryAiSession={() => {
          ragInitializationRef.current?.controller.abort();
          void initializeRagSession();
        }}
        onStartNewSession={authStatus === "authenticated" && ragSessionStatus === "unavailable" ? () => {
          if (window.confirm("Start a new RAG session and clear all attachments from the previous session?")) {
            void handleClearAttachments();
          }
        } : undefined}
        aiSessionError={ragSessionStatus === "error" || ragSessionStatus === "unavailable"}
        aiSources={aiSources}
        canSearch={canSearch}
        err={err}
        hasItems={items.length > 0}
        attachments={authStatus === "authenticated" && aiSessionReady ? attachments : []}
        loading={loading}
        onApplyPrefix={applySearchPrefix}
        onAskAi={handleAskAi}
        onCopyAiAnswer={handleCopyAiAnswer}
        onClearAttachments={handleClearAttachments}
        onDeleteAttachment={handleDeleteAttachment}
        deletingAttachment={deletingAttachment}
        onQueryChange={handleQueryChange}
        onRequestUpload={handleRequestUpload}
        onToggleAi={handleToggleAi}
        onToggleTrr318={setTrr318Enabled}
        trr318Enabled={trr318Enabled}
        onUploadDocument={handleUploadDocument}
        onYearRangeChange={setYearRange}
        prefixButtonClass={prefixButtonClass}
        query={q}
        searchInputClass={searchInputClass}
        searchInputRef={searchInputRef}
        uploadDocumentsLoading={authStatus === "loading" || ragSessionStatus === "loading"}
        uploadDocumentsReady={authStatus === "authenticated" && aiSessionReady}
        yearRange={yearRange}
      />

      {!aiEnabled && describeIri ? (
        <DescribeResultPanel
          body={describeBody}
          contentType={describeContentType}
          error={describeError}
          iri={describeIri}
          isDark={isDark}
          loading={describeLoading}
          parseError={describeParseError}
          prefixes={describePrefixes}
          quads={describeQuads}
        />
      ) : null}

      <PaperResultsList
        canSearch={canSearch}
        details={details}
        detailsClass={detailsClass}
        detailsErr={detailsErr}
        detailsLoading={detailsLoading}
        hasMore={hasMore}
        isDark={isDark}
        items={items}
        loadMoreRef={loadMoreRef}
        loadingMore={loadingMore}
        onSelectAuthor={handleAuthorSelect}
        onSharePaper={handleSharePaper}
        onTogglePaperOpen={togglePaperOpen}
        openIds={openIds}
        subtleTextClass={subtleTextClass}
      />

      <DiceFooter />
    </PageContainer>
  );
}
