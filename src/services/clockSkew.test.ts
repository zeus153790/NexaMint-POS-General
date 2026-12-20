import { describe, expect, it } from "vitest";
import { CLOCK_SKEW_WARN_MS, computeClockSkew } from "./clockSkew";

const MINUTE = 60 * 1000;

describe("computeClockSkew", () => {
  it("stays silent when the device clock matches the server", () => {
    const now = Date.parse("2026-12-20T03:00:00.000Z");
    expect(computeClockSkew(now, now - 100, now + 100)).toBeNull();
  });

  it("stays silent at exactly the 5-minute threshold", () => {
    const now = Date.parse("2026-12-20T03:00:00.000Z");
    expect(computeClockSkew(now, now + CLOCK_SKEW_WARN_MS, now + CLOCK_SKEW_WARN_MS)).toBeNull();
  });

  it("warns when the device is behind (flat-battery clock reset)", () => {
    const server = Date.parse("2026-12-20T03:00:00.000Z");
    const device = server - 3 * 60 * MINUTE;
    const skew = computeClockSkew(server, device, device + 200);
    expect(skew?.deviceAhead).toBe(false);
    expect(skew?.skewMinutes).toBe(180);
  });

  it("warns when the device is ahead", () => {
    const server = Date.parse("2026-12-20T03:00:00.000Z");
    const device = server + 42 * MINUTE;
    const skew = computeClockSkew(server, device, device + 200);
    expect(skew?.deviceAhead).toBe(true);
    expect(skew?.skewMinutes).toBe(42);
  });

  it("does not read network latency as skew (midpoint comparison)", () => {
    const server = Date.parse("2026-12-20T03:00:00.000Z");
    // 4-second round trip, server stamped in the middle: no skew.
    expect(computeClockSkew(server, server - 2000, server + 2000)).toBeNull();
  });

  it("returns null for unparseable input", () => {
    expect(computeClockSkew(Number.NaN, 0, 0)).toBeNull();
  });
});
