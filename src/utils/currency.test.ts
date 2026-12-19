import { describe, expect, it } from "vitest";
import { formatDateTime, formatMoney, roundToWholeKyat, yangonBusinessDate } from "./currency";

describe("roundToWholeKyat", () => {
  it("rounds to the nearest kyat, half up", () => {
    expect(roundToWholeKyat(100.4)).toBe(100);
    expect(roundToWholeKyat(100.5)).toBe(101);
    expect(roundToWholeKyat(100.6)).toBe(101);
    expect(roundToWholeKyat(100)).toBe(100);
    expect(roundToWholeKyat(0.49)).toBe(0);
  });
});

describe("formatMoney", () => {
  it("never shows fractional kyat and uses the same rounding rule", () => {
    expect(formatMoney(1234.5)).toContain("1,235");
    expect(formatMoney(1234.4)).toContain("1,234");
    expect(formatMoney(1000)).toContain("1,000");
  });
});

describe("Asia/Yangon pinning", () => {
  it("formats date/time in Yangon time regardless of device timezone", () => {
    // 2026-12-19T18:00:00Z is 2026-12-20 00:30 in Asia/Yangon (UTC+6:30).
    const formatted = formatDateTime("2026-12-19T18:00:00.000Z");
    expect(formatted).toContain("20 Dec 2026");
    expect(formatted).toContain("00:30");
  });

  it("derives the Yangon business date across the UTC midnight boundary", () => {
    expect(yangonBusinessDate(new Date("2026-12-19T17:29:59.000Z"))).toBe("2026-12-19");
    expect(yangonBusinessDate(new Date("2026-12-19T17:30:00.000Z"))).toBe("2026-12-20");
    expect(yangonBusinessDate(new Date("2026-12-19T00:00:00.000Z"))).toBe("2026-12-19");
  });
});
