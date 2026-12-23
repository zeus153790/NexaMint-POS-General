import { describe, expect, it } from "vitest";
import { previousReportRange, reportDetailMayBeIncomplete } from "./reportTotals";

describe("report detail caps", () => {
  it("flags truncation regardless of range", () => {
    expect(reportDetailMayBeIncomplete({
      truncated: true, startDate: "2026-12-23", today: "2026-12-23"
    })).toBe(true);
  });
  it("flags ranges starting before the 180-day detail window", () => {
    expect(reportDetailMayBeIncomplete({
      truncated: false, startDate: "2026-01-01", today: "2026-12-23"
    })).toBe(true);
    expect(reportDetailMayBeIncomplete({
      truncated: false, startDate: "2026-12-01", today: "2026-12-23"
    })).toBe(false);
  });
  it("computes the previous period of the same length", () => {
    expect(previousReportRange("2026-12-01", "2026-12-31"))
      .toEqual({ prevStart: "2026-10-31", prevEnd: "2026-11-30" });
    expect(previousReportRange("2026-12-23", "2026-12-23"))
      .toEqual({ prevStart: "2026-12-22", prevEnd: "2026-12-22" });
  });
});
