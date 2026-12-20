/**
 * Quantity entry and discount-percent math for the cart.
 * Weighed goods (rice, oil, meat by viss/kg/litre) need decimal
 * quantities; stock is numeric(14,3) server-side, so 3 decimals is the
 * precision ceiling everywhere.
 */

const WEIGHED_UNITS = new Set([
  "kg",
  "g",
  "gram",
  "grams",
  "viss",
  "kyattha",
  "lb",
  "l",
  "litre",
  "liter",
  "ml",
  "gal",
  "gallon"
]);

export function isWeighedUnit(unitLabel: string | undefined): boolean {
  return WEIGHED_UNITS.has((unitLabel ?? "").trim().toLowerCase());
}

/** Stepper increment: fine steps for weighed/fractional lines, 1 otherwise. */
export function quantityStep(unitLabel: string | undefined, quantity: number): number {
  return isWeighedUnit(unitLabel) || !Number.isInteger(quantity) ? 0.1 : 1;
}

export function roundQuantity(quantity: number): number {
  return Math.round(quantity * 1000) / 1000;
}

/**
 * Parse a typed quantity ("0.35", "2", " 1.5 "). Returns null for
 * anything that is not a positive number with at most 3 decimals, so a
 * typo never silently changes a line. Zero is allowed as an explicit
 * remove-line entry.
 */
export function parseQuantityInput(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+(\.\d{1,3})?$/.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/** Display quantity without float dust: 0.30000000004 -> "0.3", 2 -> "2". */
export function formatQuantity(quantity: number): string {
  return String(roundQuantity(quantity));
}

/**
 * Percent discount -> whole-kyat amount. Percent is clamped to 0-100 and
 * the amount to the subtotal; rounding is to the nearest kyat (half up),
 * matching the whole-kyat total rule.
 */
export function discountAmountForPercent(subtotal: number, percent: number): number {
  if (!Number.isFinite(subtotal) || !Number.isFinite(percent) || subtotal <= 0 || percent <= 0) {
    return 0;
  }
  const clampedPercent = Math.min(100, percent);
  return Math.min(Math.round(subtotal), Math.round((subtotal * clampedPercent) / 100));
}

export function parsePercentInput(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) && value <= 100 ? value : null;
}
