import type { POSTransaction, PrinterSettings } from "../types/pos";

/**
 * Last completed sale's receipt payload, kept on the terminal so the
 * cashier can reprint after a printer jam / blocked print window
 * (Silent Essentials audit, section 8: previously a dead end once the
 * cart cleared).
 *
 * Stored in localStorage, scoped per store like receipt settings: a
 * terminal reprovisioned to another shop must never reprint the previous
 * shop's receipt. Only the single most recent sale is kept; the offline
 * queue panel covers reprinting older queued/synced rows still on device.
 */

const STORAGE_PREFIX = "nexamint-pos-last-receipt:";

export interface LastReceipt {
  transaction: POSTransaction;
  printerSettings: PrinterSettings;
  savedAt: string;
}

function storageKey(storeId: string) {
  return `${STORAGE_PREFIX}${storeId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Shape-check a parsed payload; a corrupt entry must never crash the till. */
export function parseLastReceipt(raw: string | null, storeId: string): LastReceipt | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.transaction) || !isRecord(parsed.printerSettings)) {
      return null;
    }
    const transaction = parsed.transaction as unknown as POSTransaction;
    if (
      transaction.storeId !== storeId ||
      typeof transaction.transactionNumber !== "string" ||
      typeof transaction.createdAt !== "string" ||
      !Array.isArray(transaction.items) ||
      transaction.items.length === 0 ||
      !isRecord(transaction.totals) ||
      typeof transaction.totals.total !== "number" ||
      !Array.isArray(transaction.payments)
    ) {
      return null;
    }
    const savedAtMs = typeof parsed.savedAt === "string" ? new Date(parsed.savedAt).getTime() : NaN;
    if (Number.isFinite(savedAtMs) && Date.now() - savedAtMs > LAST_RECEIPT_MAX_AGE_MS) {
      return null;
    }
    const settings = parsed.printerSettings as unknown as PrinterSettings;
    return {
      transaction,
      printerSettings: {
        printerType: settings.printerType === "escpos_serial" ? "escpos_serial" : "browser",
        paperWidth: settings.paperWidth === "58mm" ? "58mm" : "80mm",
        receiptFooter: typeof settings.receiptFooter === "string" ? settings.receiptFooter : ""
      },
      savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : transaction.createdAt
    };
  } catch {
    return null;
  }
}

/** Security audit M6: approval tokens and customer phone must not sit
 * in plaintext localStorage after the sale. The reprint copy keeps
 * everything a receipt needs and nothing reusable. */
export function sanitizeLastReceiptTransaction(transaction: POSTransaction): POSTransaction {
  return {
    ...transaction,
    customerPhone: undefined,
    discountApprovalToken: undefined,
    manualApprovalToken: undefined
  };
}

export const LAST_RECEIPT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function saveLastReceipt(transaction: POSTransaction, printerSettings: PrinterSettings) {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") {
    return;
  }
  try {
    const payload: LastReceipt = {
      transaction: sanitizeLastReceiptTransaction(transaction),
      printerSettings,
      savedAt: new Date().toISOString()
    };
    window.localStorage.setItem(storageKey(transaction.storeId), JSON.stringify(payload));
    window.dispatchEvent(new Event("nexamint:last-receipt-changed"));
  } catch {
    // Reprint is a recovery aid; storage failure must not fail the sale.
  }
}

export function getLastReceipt(storeId?: string): LastReceipt | null {
  if (!storeId || typeof window === "undefined" || typeof window.localStorage === "undefined") {
    return null;
  }
  try {
    return parseLastReceipt(window.localStorage.getItem(storageKey(storeId)), storeId);
  } catch {
    return null;
  }
}
