// @vitest-environment node
import { describe, expect, it } from "vitest";
import { hashPassword, matchesPassword } from "./password";
import { sparqlIri } from "./sparqlIri";
import { limitedBody, readQuestion, reserve } from "./requestLimits";

describe("input boundaries", () => {
  it("preserves encoded resource paths and rejects IRIREF delimiters", () => {
    expect(sparqlIri("https://example.org/a%20b/c")).toBe("<https://example.org/a%20b/c>");
    for (const delimiter of [">", "<", " ", "\\", "\n", "{"]) {
      expect(() => sparqlIri(`https://example.org/a${delimiter}b`)).toThrow();
    }
  });

  it("enforces bcrypt's byte boundary on both creation and authentication", async () => {
    const password = "é".repeat(36);
    const digest = await hashPassword(password);
    expect(await matchesPassword(password, digest)).toBe(true);
    expect(await matchesPassword(password + "x", digest)).toBe(false);
    await expect(hashPassword(password + "x")).rejects.toThrow();
  });

  it("checks actual body bytes when the length header is absent", async () => {
    const request = new Request("http://localhost", { method: "POST", body: "äbc" });
    await expect(limitedBody(request, 3)).rejects.toMatchObject({ status: 413 });
  });

  it("enforces question length after decoding", async () => {
    const request = new Request("http://localhost", {
      method: "POST", body: JSON.stringify({ question: "x".repeat(4001) }),
    });
    await expect(readQuestion(request)).rejects.toMatchObject({ status: 400 });
  });

  it("releases concurrency slots while retaining the rate budget", () => {
    const release = reserve(["test-budget", 2, 1]);
    expect(() => reserve(["test-budget", 2, 1])).toThrow();
    release();
    reserve(["test-budget", 2, 1])();
    expect(() => reserve(["test-budget", 2, 1])).toThrow();
  });
});
