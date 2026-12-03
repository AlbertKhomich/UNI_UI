import { normalizeErrorMessage } from "./errors";

function detail(value: unknown): string {
  if (typeof value === "string") {
    const message = value.trim();
    if (!message || message.startsWith("<") || /^failed to upload document(?:[.!]| \(HTTP \d+\))?$/i.test(message)) return "";
    return normalizeErrorMessage(message, "");
  }
  if (Array.isArray(value)) return value.map(detail).filter(Boolean).join("; ").slice(0, 220);
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  return detail(record.detail) || detail(record.message) || detail(record.msg) || detail(record.error) || detail(record.text);
}

export function uploadErrorMessage(status: number, payload: unknown): string {
  const hints: Record<number, string> = {
    400: "The upload request was invalid. Select your files again.",
    401: "Sign in again to upload documents.",
    403: "You do not have permission to upload documents.",
    408: "The upload timed out. Try again with a smaller file.",
    415: "The server does not accept this file type.",
    422: "The server could not process the selected documents.",
    429: "Wait for any active upload to finish, then try again shortly.",
    502: "The document service is unavailable. Try again shortly.",
    503: "The document service is unavailable. Try again shortly.",
    504: "The document service timed out. Try again shortly.",
  };
  const upstream = payload && typeof payload === "object" && "upstream" in payload ? payload.upstream : undefined;
  const message = detail(upstream) || detail(payload);
  if (status === 413) {
    const limit = "The maximum total upload size is 16 MiB per request, including form data.";
    const context = message && message !== "Request body exceeds the size limit." ? message + " " : "";
    return `${context}${limit} (HTTP 413)`;
  }
  const reason = message === "Too many requests. Try again shortly." ? hints[429] : message;
  return `${reason || hints[status] || "The server could not complete the upload."} (HTTP ${status})`;
}
