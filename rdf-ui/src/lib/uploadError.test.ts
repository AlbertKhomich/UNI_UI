import { expect, it } from "vitest";
import { uploadErrorMessage } from "./uploadError";

it("explains an HTML gateway rejection without displaying the HTML", () => {
  expect(uploadErrorMessage(413, "<html>gateway</html>")).toMatch(/smaller files.*HTTP 413/);
});

it("shows the upstream validation reason behind a generic proxy error", () => {
  expect(uploadErrorMessage(422, {
    error: "Failed to upload document", upstream: { detail: [{ msg: "Unreadable PDF" }] },
  })).toBe("Unreadable PDF (HTTP 422)");
});

it("includes the application size limit on a local size rejection", () => {
  expect(uploadErrorMessage(413, { error: "Request body exceeds the size limit." })).toMatch(/16 MiB.*HTTP 413/);
});
