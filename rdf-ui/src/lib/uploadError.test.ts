import { expect, it } from "vitest";
import { uploadErrorMessage } from "./uploadError";

it.each([null, "<html>gateway</html>"])("shows the total size limit for a gateway rejection", payload => {
  expect(uploadErrorMessage(413, payload)).toBe("The maximum total upload size is 16 MiB per request, including form data. (HTTP 413)");
});

it("shows the upstream validation reason behind a generic proxy error", () => {
  expect(uploadErrorMessage(422, {
    error: "Failed to upload document", upstream: { detail: [{ msg: "Unreadable PDF" }] },
  })).toBe("Unreadable PDF (HTTP 422)");
});

it("includes the application size limit on a local size rejection", () => {
  expect(uploadErrorMessage(413, { error: "Request body exceeds the size limit." })).toMatch(/16 MiB.*HTTP 413/);
});

it("preserves a file-count error alongside the size limit", () => {
  expect(uploadErrorMessage(413, { error: "Upload up to five files at a time." })).toMatch(/five files.*16 MiB.*HTTP 413/);
});
