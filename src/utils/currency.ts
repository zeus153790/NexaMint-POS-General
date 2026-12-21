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

// Intl formatters are expensive to construct and formatMoney runs for every
// product tile / cart line, so cache one formatter per currency for the
// lifetime of the page.
const moneyFormatters = new Map<string, Intl.NumberFormat>();

function moneyFormatter(currency: string) {
  let formatter = moneyFormatters.get(currency);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: 0,
      maximumFractionDigits: 0
    });
    moneyFormatters.set(currency, formatter);
  }
  return formatter;
}

export function formatMoney(value: number, currency = "MMK") {
  return moneyFormatter(currency).format(roundToWholeKyat(value));
}

const dateTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: YANGON_TIME_ZONE
});

export function formatDateTime(value: string) {
  return dateTimeFormatter.format(new Date(value));
}

/** Business date (YYYY-MM-DD) in Asia/Yangon for the given instant. */
const businessDateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: YANGON_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

// The business date only changes at Yangon midnight; cache it for a minute
// so a 120-tile grid render does not format the same date 120 times.
let cachedBusinessDate: { minute: number; value: string } | null = null;

export function yangonBusinessDate(date: Date = new Date()) {
  const minute = Math.floor(date.getTime() / 60000);
  if (cachedBusinessDate?.minute === minute) {
    return cachedBusinessDate.value;
  }
  const parts = businessDateFormatter.formatToParts(date);
  const valueFor = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const value = `${valueFor("year")}-${valueFor("month")}-${valueFor("day")}`;
  cachedBusinessDate = { minute, value };
  return value;
}
