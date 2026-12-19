import { describe, expect, it } from "vitest";
import {
  buildSplitPayments,
  parseTenderAmount,
  remainingForTender,
  validateSplitTenders,
  type SplitTenderInput
} from "./splitPayment";

const tender = (method: SplitTenderInput["method"], amount: string, extra: Partial<SplitTenderInput> = {}): SplitTenderInput => ({
  method,
  amount,
  ...extra
});

describe("parseTenderAmount", () => {
  it("parses whole kyat, tolerating commas and spaces", () => {
    expect(parseTenderAmount("5000")).toBe(5000);
    expect(parseTenderAmount("5,000")).toBe(5000);
    expect(parseTenderAmount(" 12 500 ")).toBe(12500);
    expect(parseTenderAmount("0")).toBe(0);
  });

  it("rejects blank, decimal, negative and non-numeric entry", () => {
    expect(parseTenderAmount("")).toBeNull();
    expect(parseTenderAmount("5000.50")).toBeNull();
    expect(parseTenderAmount("-5000")).toBeNull();
    expect(parseTenderAmount("abc")).toBeNull();
    expect(parseTenderAmount("5k")).toBeNull();
  });
});

describe("validateSplitTenders", () => {
  it("accepts tenders summing exactly to the total", () => {
    const result = validateSplitTenders([tender("cash", "3000"), tender("kbzpay", "7000")], 10000);
    expect(result).toMatchObject({ ok: true, tenderedTotal: 10000, remaining: 0, change: 0 });
  });

  it("accepts two wallet tenders of the same method", () => {
    const result = validateSplitTenders([tender("kbzpay", "4000"), tender("kbzpay", "6000")], 10000);
    expect(result.ok).toBe(true);
  });

  it("requires at least two tenders", () => {
    expect(validateSplitTenders([tender("cash", "10000")], 10000).error).toBe("too-few-tenders");
    expect(validateSplitTenders([], 10000).error).toBe("too-few-tenders");
  });

  it("rejects a second cash row", () => {
    const result = validateSplitTenders([tender("cash", "5000"), tender("cash", "5000")], 10000);
    expect(result.error).toBe("multiple-cash");
  });

  it("rejects zero, blank and fractional amounts", () => {
    expect(validateSplitTenders([tender("cash", "0"), tender("kbzpay", "10000")], 10000).error).toBe("invalid-amount");
    expect(validateSplitTenders([tender("cash", ""), tender("kbzpay", "10000")], 10000).error).toBe("invalid-amount");
    expect(validateSplitTenders([tender("cash", "4999.5"), tender("kbzpay", "5000")], 10000).error).toBe("invalid-amount");
  });

  it("reports the remaining amount when under the total", () => {
    const result = validateSplitTenders([tender("cash", "3000"), tender("wavepay", "2000")], 10000);
    expect(result).toMatchObject({ ok: false, error: "under-total", tenderedTotal: 5000, remaining: 5000 });
  });

  it("treats cash overpay as change on the cash portion only", () => {
    // 7,000 by KBZPay + a 5,000 note for a 10,000 bill: 2,000 change.
    const result = validateSplitTenders([tender("kbzpay", "7000"), tender("cash", "5000")], 10000);
    expect(result).toMatchObject({ ok: true, tenderedTotal: 12000, remaining: 0, change: 2000 });
  });

  it("rejects wallet overpay", () => {
    const result = validateSplitTenders([tender("kbzpay", "7000"), tender("wavepay", "5000")], 10000);
    expect(result.error).toBe("over-total");
  });

  it("rejects overpay larger than the cash tendered", () => {
    // Wallet alone already exceeds the bill; the cash cannot absorb it.
    const result = validateSplitTenders([tender("kbzpay", "11000"), tender("cash", "1000")], 10000);
    expect(result.error).toBe("over-total");
  });

  it("rejects cash that would apply nothing to the bill", () => {
    const result = validateSplitTenders([tender("kbzpay", "10000"), tender("cash", "1000")], 10000);
    expect(result.error).toBe("over-total");
  });
});

describe("remainingForTender", () => {
  it("fills a row with what the other rows leave unpaid", () => {
    const tenders = [tender("cash", "3000"), tender("kbzpay", "")];
    expect(remainingForTender(tenders, 1, 10000)).toBe(7000);
    // Re-filling an already-entered row replaces, not adds to, its amount.
    expect(remainingForTender([tender("cash", "3000"), tender("kbzpay", "6500")], 1, 10000)).toBe(7000);
  });

  it("returns null when other rows already cover or overpay the bill", () => {
    expect(remainingForTender([tender("cash", "10000"), tender("kbzpay", "")], 1, 10000)).toBeNull();
    expect(remainingForTender([tender("cash", "12000"), tender("kbzpay", "")], 1, 10000)).toBeNull();
  });
});

describe("buildSplitPayments", () => {
  it("records one payment per tender summing exactly to the total", () => {
    const payments = buildSplitPayments(
      [
        tender("cash", "5000"),
        tender("kbzpay", "7000", { reference: " 123456 ", paymentAccountId: "acct-1", paymentAccountLabel: "Shop KBZPay" })
      ],
      10000
    );
    expect(payments).toEqual([
      { method: "cash", amount: 3000, receivedAmount: 5000, changeAmount: 2000 },
      {
        method: "kbzpay",
        amount: 7000,
        reference: "123456",
        paymentAccountId: "acct-1",
        paymentAccountLabel: "Shop KBZPay"
      }
    ]);
    expect(payments.reduce((sum, payment) => sum + payment.amount, 0)).toBe(10000);
  });

  it("records exact tenders without change", () => {
    const payments = buildSplitPayments([tender("mmqr", "4000"), tender("bank_transfer", "6000")], 10000);
    expect(payments.map((payment) => payment.amount)).toEqual([4000, 6000]);
    expect(payments[0].reference).toBeUndefined();
  });

  it("throws instead of building payments for an invalid split", () => {
    expect(() => buildSplitPayments([tender("cash", "1000"), tender("kbzpay", "1000")], 10000)).toThrow();
  });
});
