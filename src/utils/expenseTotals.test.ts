import { describe, expect, it } from "vitest";
import { unifiedExpenseTotals, unifiedFromProfitLoss } from "./expenseTotals";

describe("unified expense totals", () => {
  it("sums legacy + accrual and subtracts other income", () => {
    const totals = unifiedExpenseTotals({
      legacyOperating: 50000,
      accrualOperating: 300000,
      accrualOther: 20000,
      otherIncome: 10000
    });
    expect(totals.deduction).toBe(360000);
  });

  it("matches Finances P&L net profit without double-counting legacy", () => {
    // P&L: operating 350k already includes 50k legacy.
    const totals = unifiedFromProfitLoss({
      operatingExpenses: 350000,
      otherExpenses: 20000,
      otherIncome: 10000,
      legacyOperatingExpenses: 50000
    });
    expect(totals.deduction).toBe(360000);
    expect(totals.accrualOperating).toBe(300000);
    expect(totals.legacyOperating).toBe(50000);
    // Same inputs through the parts path agree exactly.
    expect(
      unifiedExpenseTotals({
        legacyOperating: totals.legacyOperating,
        accrualOperating: totals.accrualOperating,
        accrualOther: totals.accrualOther,
        otherIncome: totals.otherIncome
      }).deduction
    ).toBe(totals.deduction);
  });

  it("treats missing/non-finite parts as zero", () => {
    expect(unifiedExpenseTotals({}).deduction).toBe(0);
    expect(unifiedExpenseTotals({ legacyOperating: Number.NaN, accrualOperating: 100 }).deduction).toBe(100);
  });
});
