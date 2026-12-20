import type { Product } from "../types/pos";

/**
 * Device-local frequent-products strip. Cashier terminals never see the
 * sales ledger (cost/owner data), so "frequent" is learned on this device
 * from adds to cart, per shop. Counts only — no prices, no customer data.
 * The strip appears once a product has been added at least twice, so a
 * fresh terminal shows nothing instead of a misleading "favourites" row.
 */
const STORAGE_PREFIX = "nexamint-pos-frequent:";
const MAX_TRACKED = 200;
export const FREQUENT_STRIP_SIZE = 8;
export const FREQUENT_MIN_ADDS = 2;

export type FrequentCounts = Record<string, number>;

export function parseFrequentCounts(raw: string | null | undefined): FrequentCounts {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const counts: FrequentCounts = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        counts[id] = Math.floor(value);
      }
    }
    return counts;
  } catch {
    return {};
  }
}

export function recordFrequentAdd(counts: FrequentCounts, productId: string): FrequentCounts {
  const next = { ...counts, [productId]: (counts[productId] ?? 0) + 1 };
  const ids = Object.keys(next);
  if (ids.length > MAX_TRACKED) {
    // Drop the least-added entries so storage stays bounded on big catalogs.
    ids
      .sort((a, b) => next[a] - next[b])
      .slice(0, ids.length - MAX_TRACKED)
      .forEach((id) => delete next[id]);
  }
  return next;
}

/** Top frequent products that exist, are active, and are in stock. */
export function frequentStripProducts(
  products: Product[],
  counts: FrequentCounts,
  limit = FREQUENT_STRIP_SIZE
): Product[] {
  return products
    .filter(
      (product) =>
        product.isActive !== false &&
        product.stock > 0 &&
        (counts[product.id] ?? 0) >= FREQUENT_MIN_ADDS
    )
    .sort((a, b) => (counts[b.id] ?? 0) - (counts[a.id] ?? 0) || a.name.localeCompare(b.name))
    .slice(0, limit);
}

function storage(): Storage | undefined {
  try {
    return typeof window !== "undefined" ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function loadFrequentCounts(clientId: string | undefined): FrequentCounts {
  if (!clientId) return {};
  return parseFrequentCounts(storage()?.getItem(`${STORAGE_PREFIX}${clientId}`));
}

export function noteFrequentAdd(clientId: string | undefined, productId: string): void {
  if (!clientId || !productId || productId === "manual") return;
  const store = storage();
  if (!store) return;
  try {
    const key = `${STORAGE_PREFIX}${clientId}`;
    store.setItem(key, JSON.stringify(recordFrequentAdd(parseFrequentCounts(store.getItem(key)), productId)));
    window.dispatchEvent(new Event("nexamint:frequent-changed"));
  } catch {
    // Frequent strip is a convenience; never block a sale on storage.
  }
}
