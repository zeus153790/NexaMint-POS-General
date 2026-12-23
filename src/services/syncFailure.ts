import type { POSTransaction } from "../types/pos";

/**
 * Poison-queue handling for offline sales (Batch S1).
 *
 * A queued sale can fail sync in two very different ways:
 * - transient: the network, session or server state may be fixed by simply
 *   trying again later (offline, expired PIN session, wrong cashier logged
 *   in, server 5xx). These stay "failed" and keep retrying.
 * - permanent: the server validated the frozen payload and rejected it in a
 *   way the same payload can never pass (totals/tax/payment mismatch, stock
 *   gone, manager-only discount rung by a cashier, branch/customer scope).
 *   Retrying forever only hides the problem, so these become "dead_letter":
 *   automatic sync skips them, the Offline panel shows the exact error, and
 *   a manager/owner can retry (after fixing the cause, e.g. restocking) or
 *   discard the local record with confirmation.
 *
 * Unknown errors default to transient: never dead-letter a sale we do not
 * understand, because a wrongly dead-lettered sale stops syncing until a
 * human notices, while a transient failure keeps its chance to recover.
 */
export type SyncFailureKind = "transient" | "permanent";

const permanentPatterns: RegExp[] = [
  /transaction totals do not match/i,
  /payment total does not match/i,
  /rounding adjustment does not match/i,
  /transaction tax does not match/i,
  /does not have enough stock/i,
  /(product|variant) was not found/i,
  /only a manager can approve a cashier discount/i,
  /counter does not belong/i,
  /customer (does not belong|id is invalid)/i,
  /saved receipt customer cannot be changed/i,
  /cannot submit sales for another branch/i,
  /cash shift does not belong to the terminal branch/i,
  /sale and held order must use the same branch/i,
  /cannot check out an order from another branch/i,
  /checkout cart changed from the held order/i,
  /open order (is no longer available|was not found)/i,
  /open orders are not enabled/i,
  /manual item prices cannot be negative/i,
  /quantity must be greater than zero/i,
  /must contain at least one item/i,
  /must contain a payment/i,
  /(totals|discount|payment amount) cannot be negative/i,
  /payment method is not supported/i,
  // Batch B: queued-price variance outside policy needs a manager, and
  // the U2-U4 validation errors below can never pass for the frozen
  // payload -- dead-letter for review instead of retrying forever.
  /manager review required/i,
  /expired stock cannot be sold/i,
  /wholesale pricing is not allowed/i,
  /pack selling is not configured/i,
  /insufficient stock at this branch/i,
  /variant does not have enough stock/i,
  // Khaata credit validation (Batch A): the frozen payload can never pass
  // as-is -- customer missing/not enabled/over limit at sync time. Dead-
  // letter so a manager sees it and can retry after a repayment or a
  // limit change instead of the sale retrying silently forever.
  /credit limit exceeded/i,
  /credit sale needs a customer/i,
  /credit is not enabled/i,
  /credit customer was not found/i,
  /payment account (does not|id is invalid)/i,
  /cannot use a wallet payment account/i,
  /payload is missing storeid/i,
  /local-only client/i,
  /(branch|shift) id is invalid/i,
  /an open cash shift is required before a cashier can complete a sale/i,
  // Batch C: unapproved manual items / manual module off can never pass
  // for the frozen payload; dead-letter for manager review.
  /manual item needs manager approval/i,
  /manual items are not enabled/i,
  /an open cash shift is required before completing a sale/i
];

const transientPatterns: RegExp[] = [
  // Wrong cashier logged in for this queued sale, or a pre-S1 server that
  // still rejects closed shifts: retrying with the right session (or after
  // the S1 migration) can succeed, so this must never dead-letter.
  /cash shift is not open/i,
  /terminal session is invalid/i,
  /store access denied/i,
  /registered (cashier )?terminal/i,
  /checkout settings were not found/i,
  /failed to fetch|network|timeout|timed out|connection/i,
  /\b(429|500|502|503|504)\b/
];

export function classifySyncFailure(message: string | undefined | null): SyncFailureKind {
  const text = (message ?? "").trim();
  if (!text) {
    return "transient";
  }
  if (transientPatterns.some((pattern) => pattern.test(text))) {
    return "transient";
  }
  if (permanentPatterns.some((pattern) => pattern.test(text))) {
    return "permanent";
  }
  return "transient";
}

/** Status a sale lands in after a failed sync attempt. */
export function statusAfterSyncFailure(
  message: string | undefined | null
): Extract<POSTransaction["syncStatus"], "failed" | "dead_letter"> {
  return classifySyncFailure(message) === "permanent" ? "dead_letter" : "failed";
}

/** Automatic sync attempts these; dead-lettered sales wait for a human. */
export function isSyncableSaleStatus(status: POSTransaction["syncStatus"]): boolean {
  return status !== "synced" && status !== "dead_letter";
}

/**
 * Only sales that already failed (transiently or permanently) may be
 * discarded from the device. A queued/syncing sale has not had its chance
 * to reach the server yet, and a synced sale is already recorded there.
 */
export function canDiscardSale(status: POSTransaction["syncStatus"]): boolean {
  return status === "failed" || status === "dead_letter";
}

export function canRetrySale(status: POSTransaction["syncStatus"]): boolean {
  return status === "failed" || status === "dead_letter";
}
