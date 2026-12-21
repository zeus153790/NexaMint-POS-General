import type { Product } from "../types/pos";
import { yangonBusinessDate } from "./currency";
import { DEFAULT_EXPIRY_ALERT_DAYS, expirySummary } from "./expiry";

/**
 * Sell-grid search ranking for Enter-adds-first: an exact barcode/SKU
 * match always wins, then name prefix, then any substring match.
 * Retired products never appear. Counter filtering stays with the caller.
 */
export function rankProductMatches(products: Product[], search: string): Product[] {
  const query = search.trim().toLowerCase();
  const active = products.filter((product) => product.isActive !== false);
  if (!query) {
    return active;
  }
  const scored: Array<{ product: Product; score: number; index: number }> = [];
  active.forEach((product, index) => {
    const name = product.name.toLowerCase();
    const nameMm = product.nameMm?.toLowerCase() ?? "";
    const sku = product.sku.toLowerCase();
    const barcode = product.barcode?.toLowerCase() ?? "";
    const qrCode = product.qrCode?.toLowerCase() ?? "";
    let score = -1;
    if (barcode === query || qrCode === query || sku === query) {
      score = 0;
    } else if (name.startsWith(query) || nameMm.startsWith(query) || sku.startsWith(query)) {
      score = 1;
    } else if (
      name.includes(query) ||
      nameMm.includes(query) ||
      sku.includes(query) ||
      barcode.includes(query) ||
      qrCode.includes(query)
    ) {
      score = 2;
    }
    if (score >= 0) {
      scored.push({ product, score, index });
    }
  });
  return scored
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.product);
}

/** First product Enter should add: best match that is actually in stock. */
export function firstAddableMatch(
  rankedProducts: Product[],
  search: string,
  businessDate: string = yangonBusinessDate()
): Product | undefined {
  if (!search.trim()) {
    return undefined;
  }
  // Callers pass the already-ranked list; re-ranking here doubled the
  // per-keystroke search cost on large catalogs.
  return rankedProducts.find(
    (product) => expirySummary(product, businessDate, product.expiryAlertDays ?? DEFAULT_EXPIRY_ALERT_DAYS).sellableQty > 0
  );
}
