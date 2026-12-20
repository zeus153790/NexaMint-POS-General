/**
 * Blind cash count + blank-actual guards (U1).
 *
 * Blind count: expected cash / variance stay hidden until the cashier has
 * entered a count, so the count cannot be anchored to the expected figure.
 * Blank actual: an empty closeout field is "not counted", never zero —
 * Number("") === 0 previously saved blank wallet closeouts as 0.
 */
export function isBlankActual(value: string | undefined | null) {
  return value === undefined || value === null || value.trim() === "";
}

/** Parse a counted/actual amount; undefined when blank or invalid. */
export function parseActualAmount(value: string | undefined | null): number | undefined {
  if (isBlankActual(value)) return undefined;
  const amount = Number((value as string).trim());
  return Number.isFinite(amount) && amount >= 0 ? amount : undefined;
}

export function hasEnteredCount(countedCash: string, denominationCounts: Record<number, string>) {
  if (!isBlankActual(countedCash)) return true;
  return Object.values(denominationCounts).some((value) => !isBlankActual(value));
}

/** Expected/variance may be shown only after a count has been entered. */
export function shouldRevealExpected(countedCash: string, denominationCounts: Record<number, string>) {
  return hasEnteredCount(countedCash, denominationCounts);
}
