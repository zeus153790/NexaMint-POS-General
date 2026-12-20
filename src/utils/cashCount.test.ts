import { describe, expect, it } from "vitest";
import { hasEnteredCount, isBlankActual, parseActualAmount, shouldRevealExpected } from "./cashCount";

describe("blank actual guard", () => {
  it("blank is not zero", () => {
    expect(isBlankActual("")).toBe(true);
    expect(isBlankActual("   ")).toBe(true);
    expect(isBlankActual(undefined)).toBe(true);
    expect(parseActualAmount("")).toBeUndefined();
    expect(parseActualAmount(undefined)).toBeUndefined();
  });

  it("explicit zero is a real count", () => {
    expect(isBlankActual("0")).toBe(false);
    expect(parseActualAmount("0")).toBe(0);
    expect(parseActualAmount(" 1500 ")).toBe(1500);
  });

  it("rejects negative and non-numeric actuals", () => {
    expect(parseActualAmount("-5")).toBeUndefined();
    expect(parseActualAmount("abc")).toBeUndefined();
  });
});

describe("blind count reveal", () => {
  it("hides expected until a count is entered", () => {
    expect(shouldRevealExpected("", {})).toBe(false);
    expect(shouldRevealExpected("", { 1000: "" })).toBe(false);
    expect(shouldRevealExpected("5000", {})).toBe(true);
    expect(shouldRevealExpected("", { 1000: "3" })).toBe(true);
    expect(hasEnteredCount("0", {})).toBe(true);
  });
});
