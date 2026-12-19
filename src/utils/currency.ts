// Myanmar shops settle in whole kyat: there is no usable fractional cash.
// Every money total in the app therefore rounds to the nearest kyat
// (half up), and every date/time is pinned to Asia/Yangon so a receipt or
// report shows shop time even when the device timezone is set elsewhere.

export const YANGON_TIME_ZONE = "Asia/Yangon";

/** Round to the nearest whole kyat, halves away from zero for positive money. */
export function roundToWholeKyat(value: number) {
  return Math.round(value);
}

/** Round to 2 decimal places (the numeric(14,2) money precision in Postgres). */
export function roundToTwoDecimals(value: number) {
  return Math.round(value * 100) / 100;
}

export function formatMoney(value: number, currency = "MMK") {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0
  }).format(roundToWholeKyat(value));
}

export function formatDateTime(value: string) {
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: YANGON_TIME_ZONE
  }).format(new Date(value));
}

/** Business date (YYYY-MM-DD) in Asia/Yangon for the given instant. */
export function yangonBusinessDate(date: Date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: YANGON_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const valueFor = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${valueFor("year")}-${valueFor("month")}-${valueFor("day")}`;
}
