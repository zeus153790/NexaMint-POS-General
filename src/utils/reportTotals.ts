/**
 * Reports detail-ledger caps (Batch B F8). Headline totals come from the
 * server (get_report_totals, same formulas as Finances P&L); the client
 * detail ledger behind product/counter breakdowns and CSV detail rows is
 * capped at ACTIVITY_ROW_CAP lines inside an ACTIVITY_WINDOW_DAYS window.
 * The UI must say when detail may be incomplete instead of silently
 * truncating.
 */
export const REPORT_DETAIL_WINDOW_DAYS = 180;
export const REPORT_DETAIL_ROW_CAP = 5000;

export function reportDetailMayBeIncomplete(input: {
  truncated: boolean;
  startDate: string;
  today: string;
  windowDays?: number;
}): boolean {
  if (input.truncated) return true;
  const start = Date.parse(`${input.startDate}T00:00:00Z`);
  const today = Date.parse(`${input.today}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(today)) return false;
  const windowMs = (input.windowDays ?? REPORT_DETAIL_WINDOW_DAYS) * 86_400_000;
  return start < today - windowMs;
}

export function previousReportRange(startDate: string, endDate: string) {
  const dayMs = 86_400_000;
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  const lengthDays = Math.max(1, Math.round((end - start) / dayMs) + 1);
  const prevEnd = new Date(start - dayMs).toISOString().slice(0, 10);
  const prevStart = new Date(start - lengthDays * dayMs).toISOString().slice(0, 10);
  return { prevStart, prevEnd };
}
