/**
 * Single expense source for owner profit (U1 trust fix).
 *
 * Two ledgers exist: the accrual ledger (`expenses`, Finances P&L) and the
 * legacy cash-basis ledger (`operating_expenses`, drawer payouts + old owner
 * entries). Finances P&L already sums both; Reports used legacy only, so the
 * two net-profit numbers disagreed and rent recorded in Finances was ignored
 * in Reports. Every profit surface must use this deduction:
 *
 *   deduction = accrual operating + accrual other expense
 *             + legacy operating - other income
 *
 * matching get_financial_profit_loss: net = gross - operating(incl. legacy)
 * + other income - other expenses.
 */
export interface UnifiedExpenseTotals {
  /** Legacy cash-basis operating expenses (operating_expenses, active). */
  legacyOperating: number;
  /** Accrual operating expenses (expenses, category operating_expense). */
  accrualOperating: number;
  /** Accrual other expenses (category other_expense). */
  accrualOther: number;
  /** Accrual other income (category other_income); reduces the deduction. */
  otherIncome: number;
  /** Amount subtracted from gross profit to get net profit. */
  deduction: number;
}

function finite(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function unifiedExpenseTotals(input: {
  legacyOperating?: number;
  accrualOperating?: number;
  accrualOther?: number;
  otherIncome?: number;
}): UnifiedExpenseTotals {
  const legacyOperating = finite(input.legacyOperating);
  const accrualOperating = finite(input.accrualOperating);
  const accrualOther = finite(input.accrualOther);
  const otherIncome = finite(input.otherIncome);
  return {
    legacyOperating,
    accrualOperating,
    accrualOther,
    otherIncome,
    deduction: legacyOperating + accrualOperating + accrualOther - otherIncome
  };
}

/**
 * From a Finances P&L row. P&L `operatingExpenses` already includes legacy,
 * so legacy is reported for display only and never added twice.
 */
export function unifiedFromProfitLoss(pl: {
  operatingExpenses: number;
  otherExpenses: number;
  otherIncome: number;
  legacyOperatingExpenses: number;
}): UnifiedExpenseTotals {
  const legacyOperating = finite(pl.legacyOperatingExpenses);
  return {
    legacyOperating,
    accrualOperating: finite(pl.operatingExpenses) - legacyOperating,
    accrualOther: finite(pl.otherExpenses),
    otherIncome: finite(pl.otherIncome),
    deduction: finite(pl.operatingExpenses) + finite(pl.otherExpenses) - finite(pl.otherIncome)
  };
}
