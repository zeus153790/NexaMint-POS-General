import { describe, expect, it } from "vitest";
import { agingBuckets, creditAvailable, validateCreditTender, validateLedgerPayment } from "./khaata";

describe("khaata credit rules", () => {
  it("computes available credit and never below zero", () => {
    expect(creditAvailable(100_000, 35_000)).toBe(65_000);
    expect(creditAvailable(10_000, 12_000)).toBe(0);
    expect(creditAvailable(undefined, 0)).toBe(0);
  });

  it("requires an enabled customer and respects the limit", () => {
    expect(validateCreditTender({ amount: 100, customer: null })).toMatchObject({ ok: false, error: "no-customer" });
    expect(
      validateCreditTender({ amount: 100, customer: { creditEnabled: false, creditLimit: 1000, creditBalance: 0 } })
    ).toMatchObject({ ok: false, error: "not-enabled" });
    expect(
      validateCreditTender({ amount: 501, customer: { creditEnabled: true, creditLimit: 1000, creditBalance: 500 } })
    ).toMatchObject({ ok: false, error: "over-limit", available: 500 });
    expect(
      validateCreditTender({ amount: 500, customer: { creditEnabled: true, creditLimit: 1000, creditBalance: 500 } })
    ).toMatchObject({ ok: true });
  });

  it("allows partial repayment but not overpayment", () => {
    expect(validateLedgerPayment(400, 1000)).toBe(true);
    expect(validateLedgerPayment(1000, 1000)).toBe(true);
    expect(validateLedgerPayment(1001, 1000)).toBe(false);
    expect(validateLedgerPayment(0, 1000)).toBe(false);
  });
});

describe("supplier payable aging (FIFO)", () => {
  it("settles oldest charges first and buckets the remainder by due date", () => {
    const buckets = agingBuckets(
      [
        { amount: 100_000, dueDate: "2026-09-01", createdAt: "2026-09-01T00:00:00Z" },
        { amount: 50_000, dueDate: "2026-11-15", createdAt: "2026-11-15T00:00:00Z" },
        { amount: 20_000, dueDate: "2026-12-10", createdAt: "2026-12-10T00:00:00Z" },
        { amount: -120_000, createdAt: "2026-12-01T00:00:00Z" }
      ],
      "2026-12-20"
    );
    // 120k pays the 100k oldest + 20k of the Nov charge; 30k remains at
    // 35 days past due, 20k current.
    expect(buckets).toMatchObject({ current: 20_000, days31to60: 30_000, days61to90: 0, over90: 0, total: 50_000 });
    expect(buckets.oldestDueDate).toBe("2026-11-15");
  });

  it("is empty when fully paid", () => {
    expect(
      agingBuckets(
        [
          { amount: 5000, createdAt: "2026-12-01T00:00:00Z" },
          { amount: -5000, createdAt: "2026-12-02T00:00:00Z" }
        ],
        "2026-12-20"
      ).total
    ).toBe(0);
  });
});
