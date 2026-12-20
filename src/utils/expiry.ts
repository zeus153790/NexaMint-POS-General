import type { Product, StockLot } from "../types/pos";

/**
 * Expiry / FEFO helpers (U3).
 *
 * Stock truth stays branch_inventory (product.stock). Lots (stock_items)
 * are an overlay created on receiving: each received line with an expiry
 * date and/or batch number becomes a lot. Stock received before lot
 * tracking (or without expiry) is the "untracked pool" =
 * product.stock - sum(lot quantities), clamped at 0. A product is only
 * blocked at sale when every remaining unit sits in an expired lot —
 * untracked and fresh-lot units always sell, earliest expiry first.
 */

export const DEFAULT_EXPIRY_ALERT_DAYS = 30;

export type LotStatus = "expired" | "near_expiry" | "ok" | "no_expiry";

/** Whole days from `today` (YYYY-MM-DD) until the expiry date; negative = past. */
export function daysUntilExpiry(expiryDate: string | undefined, today: string): number | undefined {
  if (!expiryDate) return undefined;
  const expiry = Date.parse(`${expiryDate.slice(0, 10)}T00:00:00Z`);
  const start = Date.parse(`${today.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(expiry) || !Number.isFinite(start)) return undefined;
  return Math.round((expiry - start) / 86_400_000);
}

export function lotStatus(lot: StockLot, today: string, alertDays: number): LotStatus {
  const days = daysUntilExpiry(lot.expiryDate, today);
  if (days === undefined) return "no_expiry";
  if (days < 0) return "expired";
  if (days <= Math.max(0, alertDays)) return "near_expiry";
  return "ok";
}

/** FEFO order: earliest expiry first, no-expiry lots last, stable by id. */
export function fefoLots(lots: StockLot[] | undefined): StockLot[] {
  return [...(lots ?? [])]
    .filter((lot) => lot.quantity > 0)
    .sort((a, b) => {
      if (a.expiryDate && b.expiryDate) return a.expiryDate.localeCompare(b.expiryDate) || a.id.localeCompare(b.id);
      if (a.expiryDate) return -1;
      if (b.expiryDate) return 1;
      return a.id.localeCompare(b.id);
    });
}

export interface ExpirySummary {
  /** Units in expired lots. */
  expiredQty: number;
  /** Units in lots expiring within the alert window (not yet expired). */
  nearExpiryQty: number;
  /** Units that may be sold without an override: untracked + fresh lots. */
  sellableQty: number;
  /** Earliest expiry date among lots with stock, if any. */
  earliestExpiry?: string;
  /** FEFO lot to sell from first (earliest non-expired dated lot). */
  fefoLot?: StockLot;
  /** True when stock exists but all of it is expired. */
  expiredOnly: boolean;
}

export function expirySummary(product: Product, today: string, alertDays: number): ExpirySummary {
  const lots = fefoLots(product.lots);
  const lotQty = lots.reduce((sum, lot) => sum + lot.quantity, 0);
  const untrackedQty = Math.max(0, product.stock - lotQty);
  let expiredQty = 0;
  let nearExpiryQty = 0;
  let freshLotQty = 0;
  let fefoLot: StockLot | undefined;
  for (const lot of lots) {
    const status = lotStatus(lot, today, alertDays);
    if (status === "expired") {
      expiredQty += lot.quantity;
    } else {
      freshLotQty += lot.quantity;
      if (status === "near_expiry") nearExpiryQty += lot.quantity;
      if (!fefoLot && lot.expiryDate) fefoLot = lot;
    }
  }
  const sellableQty = Math.min(product.stock, untrackedQty + freshLotQty);
  return {
    expiredQty,
    nearExpiryQty,
    sellableQty,
    earliestExpiry: lots.find((lot) => lot.expiryDate)?.expiryDate,
    fefoLot,
    expiredOnly: product.stock > 0 && sellableQty <= 0 && expiredQty > 0
  };
}

export interface ExpiryReportRow {
  product: Product;
  lot: StockLot;
  status: LotStatus;
  daysLeft?: number;
  /** Cost value sitting in this lot (qty x lot unit cost or product cost). */
  valueAtCost: number;
}

/** Owner expiry list: every dated lot with stock, FEFO across products. */
export function expiryReportRows(products: Product[], today: string, alertDays: number): ExpiryReportRow[] {
  const rows: ExpiryReportRow[] = [];
  for (const product of products) {
    for (const lot of fefoLots(product.lots)) {
      if (!lot.expiryDate) continue;
      rows.push({
        product,
        lot,
        status: lotStatus(lot, today, alertDays),
        daysLeft: daysUntilExpiry(lot.expiryDate, today),
        valueAtCost: lot.quantity * (lot.unitCost ?? product.cost)
      });
    }
  }
  return rows.sort(
    (a, b) =>
      (a.lot.expiryDate ?? "").localeCompare(b.lot.expiryDate ?? "") ||
      a.product.name.localeCompare(b.product.name)
  );
}

export interface ReorderRow {
  product: Product;
  /** Units sold in the velocity window. */
  soldInWindow: number;
  suggestedQty: number;
}

/**
 * Reorder list: products at/below their low-stock threshold (including
 * out of stock), suggested quantity covers ~14 days at recent velocity
 * and at least refills to twice the threshold. Rounded up to whole units
 * for countable stock; weighed stock keeps 1dp.
 */
export function reorderRows(
  products: Product[],
  sales: Array<{ productId: string; quantity: number; createdAt: string }>,
  today: string,
  windowDays = 30,
  coverDays = 14
): ReorderRow[] {
  const since = Date.parse(`${today.slice(0, 10)}T00:00:00Z`) - windowDays * 86_400_000;
  const sold = new Map<string, number>();
  for (const entry of sales) {
    const at = Date.parse(entry.createdAt);
    if (Number.isFinite(at) && at >= since) {
      sold.set(entry.productId, (sold.get(entry.productId) ?? 0) + Math.max(0, entry.quantity));
    }
  }
  return products
    .filter((product) => product.isActive !== false && product.stock <= product.lowStockThreshold)
    .map((product) => {
      const soldInWindow = sold.get(product.id) ?? 0;
      const velocityNeed = (soldInWindow / Math.max(1, windowDays)) * coverDays;
      const thresholdNeed = product.lowStockThreshold * 2;
      const raw = Math.max(velocityNeed, thresholdNeed) - product.stock;
      const suggestedQty = Math.max(1, Math.ceil(raw * 10) / 10);
      return { product, soldInWindow, suggestedQty };
    })
    .sort((a, b) => a.product.stock - b.product.stock || b.soldInWindow - a.soldInWindow);
}
