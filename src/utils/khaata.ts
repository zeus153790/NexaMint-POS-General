/**
 * Khaata (customer credit) and supplier-payable money rules (U4a).
 * Pure helpers shared by the till, owner panels and tests. The server
 * re-checks every rule inside its RPCs; these keep the UI honest offline
 * against the last known balance/limit.
 */

export function creditAvailable(limit: number | undefined, balance: number | undefined): number {
  if (!Number.isFinite(limit) || !Number.isFinite(balance)) return 0;
  return Math.min(limit as number, Math.max(0, Math.round(((limit as number) - (balance as number)) * 100) / 100));
}

export type CreditTenderError = "no-customer" | "not-enabled" | "over-limit" | "invalid-amount";

export function validateCreditTender(input: {
  amount: number;
  customer?: { creditEnabled?: boolean; creditLimit?: number; creditBalance?: number } | null;
}): { ok: true; available: number } | { ok: false; error: CreditTenderError; available: number } {
  const available = creditAvailable(input.customer?.creditLimit, input.customer?.creditBalance);
  if (!input.customer) return { ok: false, error: "no-customer", available };
  if (!input.customer.creditEnabled) return { ok: false, error: "not-enabled", available };
  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    return { ok: false, error: "invalid-amount", available };
  }
  if (input.amount > available + 0.005) return { ok: false, error: "over-limit", available };
  return { ok: true, available };
}

/** A repayment/payment may be partial but never exceeds what is owed. */
export function validateLedgerPayment(amount: number, balance: number): boolean {
  return Number.isFinite(amount) && amount > 0 && Number.isFinite(balance) && amount <= balance + 0.005;
}

export interface LedgerEntryLike {
  /** Signed: positive increases what is owed, negative pays it down. */
  amount: number;
  dueDate?: string;
  createdAt: string;
}

export interface AgingBuckets {
  current: number;
  days31to60: number;
  days61to90: number;
  over90: number;
  total: number;
  oldestDueDate?: string;
}

/**
 * FIFO aging: payments settle the oldest charges first, so the remaining
 * balance is attributed to the newest unpaid charges. Age is measured
 * from each charge's due date (falling back to its entry date).
 */
export function agingBuckets(entries: LedgerEntryLike[], today: string): AgingBuckets {
  const charges = entries
    .filter((entry) => entry.amount > 0)
    .map((entry) => ({ remaining: entry.amount, due: entry.dueDate ?? entry.createdAt.slice(0, 10) }))
    .sort((a, b) => a.due.localeCompare(b.due));
  let payments = entries.filter((entry) => entry.amount < 0).reduce((sum, entry) => sum - entry.amount, 0);
  for (const charge of charges) {
    const settled = Math.min(charge.remaining, payments);
    charge.remaining = Math.round((charge.remaining - settled) * 100) / 100;
    payments = Math.round((payments - settled) * 100) / 100;
  }
  const buckets: AgingBuckets = { current: 0, days31to60: 0, days61to90: 0, over90: 0, total: 0 };
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  for (const charge of charges) {
    if (charge.remaining <= 0) continue;
    const ageDays = Math.floor((todayMs - Date.parse(`${charge.due}T00:00:00Z`)) / 86_400_000);
    if (ageDays <= 30) buckets.current += charge.remaining;
    else if (ageDays <= 60) buckets.days31to60 += charge.remaining;
    else if (ageDays <= 90) buckets.days61to90 += charge.remaining;
    else buckets.over90 += charge.remaining;
    buckets.total += charge.remaining;
    if (!buckets.oldestDueDate || charge.due < buckets.oldestDueDate) buckets.oldestDueDate = charge.due;
  }
  for (const key of ["current", "days31to60", "days61to90", "over90", "total"] as const) {
    buckets[key] = Math.round(buckets[key] * 100) / 100;
  }
  return buckets;
}
