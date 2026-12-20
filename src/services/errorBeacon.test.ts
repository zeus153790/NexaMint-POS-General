import { beforeEach, describe, expect, it } from "vitest";
import {
  buildClientErrorPayload,
  errorFingerprint,
  resetErrorBeaconState,
  sanitizeErrorText,
  setErrorBeaconStoreId,
  shouldReport
} from "./errorBeacon";

describe("errorBeacon sanitization", () => {
  beforeEach(() => resetErrorBeaconState());

  it("strips emails, phone-like numbers, JWTs and token params", () => {
    const dirty =
      "fail for owner@shop.com tel 09712345678 jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart url /x?token=abc123&pin=1357";
    const clean = sanitizeErrorText(dirty, 500);
    expect(clean).not.toContain("owner@shop.com");
    expect(clean).not.toContain("09712345678");
    expect(clean).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(clean).not.toContain("abc123");
    expect(clean).not.toContain("1357");
  });

  it("truncates to the server caps", () => {
    expect(sanitizeErrorText("x".repeat(9000), 4000)).toHaveLength(4000);
    const payload = buildClientErrorPayload("window", new Error("y".repeat(2000)));
    expect(payload.error_message.length).toBeLessThanOrEqual(500);
  });

  it("keeps only the page path, never the query string", () => {
    const payload = buildClientErrorPayload("panel", new Error("boom"), {
      pagePath: "/pos?token=secret-value",
      userAgent: "test-agent"
    });
    expect(payload.error_page_path).toBe("/pos");
  });

  it("fingerprints are stable per source+message", () => {
    expect(errorFingerprint("window", "boom")).toBe(errorFingerprint("window", "boom"));
    expect(errorFingerprint("window", "boom")).not.toBe(errorFingerprint("panel", "boom"));
  });

  it("only accepts UUID store ids", () => {
    setErrorBeaconStoreId("not-a-uuid");
    expect(buildClientErrorPayload("window", new Error("x")).target_store_id).toBeNull();
    setErrorBeaconStoreId("123e4567-e89b-12d3-a456-426614174000");
    expect(buildClientErrorPayload("window", new Error("x")).target_store_id).toBe(
      "123e4567-e89b-12d3-a456-426614174000"
    );
  });
});

describe("errorBeacon throttle", () => {
  beforeEach(() => resetErrorBeaconState());

  it("dedupes the same fingerprint inside the window", () => {
    expect(shouldReport("fp-a", 1_000)).toBe(true);
    expect(shouldReport("fp-a", 2_000)).toBe(false);
    expect(shouldReport("fp-a", 62_000)).toBe(true);
  });

  it("caps total reports per minute", () => {
    for (let index = 0; index < 10; index += 1) {
      expect(shouldReport(`fp-${index}`, 5_000)).toBe(true);
    }
    expect(shouldReport("fp-overflow", 5_000)).toBe(false);
    expect(shouldReport("fp-overflow", 66_000)).toBe(true);
  });
});
