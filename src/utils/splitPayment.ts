import type { PaymentMethod, PaymentRecord } from "../types/pos";

/**
 * Split-payment tender entry (Batch 6).
 *
 * A tender amount is what the customer handed over for that method.
 * Wallet/bank tenders must apply exactly to the bill; only the single
 * cash tender may overpay, and the excess becomes change — mirroring the
 * single-cash flow, where `amount` is the portion applied to the total
 * and `receivedAmount`/`changeAmount` carry the physical cash. The
 * recorded payments therefore always sum exactly to the sale total,
 * which is what the server requires (record_offline_transaction sums
 * every payment and rejects a mismatch with the stated total).
 */

export type TenderMethod = Exclude<PaymentMethod, "split">;

export interface SplitTenderInput {
  method: TenderMethod;
  /** Raw cashier entry; parsed as whole kyat. */
  amount: string;
  reference?: string;
  paymentAccountId?: string;
  paymentAccountLabel?: string;
}

export type SplitValidationError =
  | "too-few-tenders"
  | "multiple-cash"
  | "invalid-amount"
  | "under-total"
  | "over-total";

export interface SplitValidation {
  ok: boolean;
  error?: SplitValidationError;
  /** Sum of every tender as entered (cash counted before change). */
  tenderedTotal: number;
  /** Still owed before the bill is covered; 0 once covered. */
  remaining: number;
  /** Cash change due when the cash tender overpays; otherwise 0. */
  change: number;
}

/** Whole-kyat amount, or null for blank/decimal/negative/non-numeric entry. */
export function parseTenderAmount(raw: string): number | null {
  const cleaned = raw.replace(/[,\s]/g, "");
  if (!/^\d+$/.test(cleaned)) {
    return null;
  }
  const amount = Number(cleaned);
  return Number.isSafeInteger(amount) ? amount : null;
}

export function validateSplitTenders(tenders: SplitTenderInput[], total: number): SplitValidation {
  const amounts = tenders.map((tender) => parseTenderAmount(tender.amount));
  const tenderedTotal = amounts.reduce<number>((sum, amount) => sum + (amount ?? 0), 0);
  const base = {
    tenderedTotal,
    remaining: Math.max(0, total - tenderedTotal),
    change: 0
  };

  if (tenders.length < 2) {
    return { ...base, ok: false, error: "too-few-tenders" };
  }
  // One pile of physical cash: a second cash row would make the change
  // attribution ambiguous, so cash must be combined into a single row.
  if (tenders.filter((tender) => tender.method === "cash").length > 1) {
    return { ...base, ok: false, error: "multiple-cash" };
  }
  if (amounts.some((amount) => amount === null || amount <= 0)) {
    return { ...base, ok: false, error: "invalid-amount" };
  }
  if (tenderedTotal < total) {
    return { ...base, ok: false, error: "under-total" };
  }

  const excess = tenderedTotal - total;
  if (excess > 0) {
    const cashIndex = tenders.findIndex((tender) => tender.method === "cash");
    const cashAmount = cashIndex >= 0 ? (amounts[cashIndex] as number) : 0;
    // Overpay is only change when it comes out of the cash tender and
    // some cash still applies to the bill (excess < cash tendered).
    if (excess >= cashAmount) {
      return { ...base, ok: false, error: "over-total" };
    }
    return { ...base, ok: true, remaining: 0, change: excess };
  }

  return { ...base, ok: true, remaining: 0 };
}

/**
 * Amount that fills this row so the tenders exactly cover the total,
 * given what the other rows already tender. Null when nothing (or a
 * negative amount) would fill it, e.g. the other rows already cover
 * or overpay the bill.
 */
export function remainingForTender(tenders: SplitTenderInput[], index: number, total: number): number | null {
  const othersTotal = tenders.reduce((sum, tender, tenderIndex) => {
    if (tenderIndex === index) {
      return sum;
    }
    return sum + (parseTenderAmount(tender.amount) ?? 0);
  }, 0);
  const remaining = total - othersTotal;
  return remaining > 0 ? remaining : null;
}

/**
 * One PaymentRecord per tender. The cash record's `amount` is reduced
 * by any change so the records sum exactly to the sale total, with the
 * physical cash kept in receivedAmount/changeAmount like single cash.
 * Call only after validateSplitTenders passes.
 */
export function buildSplitPayments(tenders: SplitTenderInput[], total: number): PaymentRecord[] {
  const validation = validateSplitTenders(tenders, total);
  if (!validation.ok) {
    throw new Error(`Cannot build split payments: ${validation.error}`);
  }

  return tenders.map((tender) => {
    const amount = parseTenderAmount(tender.amount) as number;
    if (tender.method === "cash") {
      return {
        method: tender.method,
        amount: amount - validation.change,
        receivedAmount: amount,
        changeAmount: validation.change
      };
    }
    return {
      method: tender.method,
      amount,
      reference: tender.reference?.trim() || undefined,
      paymentAccountId: tender.paymentAccountId,
      paymentAccountLabel: tender.paymentAccountLabel
    };
  });
}
