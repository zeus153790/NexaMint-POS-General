import { isSupabaseUuid } from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";
import { unifiedExpenseTotals, type UnifiedExpenseTotals } from "../utils/expenseTotals";
import type {
  BusinessTarget,
  BusinessCalculation,
  BusinessTargetType,
  FinancialCategoryType,
  FinancialExpense,
  FinancialExpenseCategory,
  FinancialExpensePayment,
  FinancialProfitLoss,
  OperatingExpensePaymentMethod,
  RecurrenceFrequency,
  RecurringExpenseTemplate
} from "../types/pos";

type ServiceResult<T> = { data?: T; error?: string; skippedReason?: string };

interface ExpenseRow {
  id: string;
  store_id: string;
  branch_id: string | null;
  branch_name: string | null;
  category_id: string;
  category_name: string;
  category_type: FinancialCategoryType;
  title: string;
  description: string | null;
  amount: number | string;
  currency: string;
  incurred_on: string;
  accounting_period: string;
  due_date: string | null;
  payment_status: FinancialExpense["paymentStatus"];
  recipient: string | null;
  reference_number: string | null;
  notes: string | null;
  paid_amount: number | string;
  outstanding_amount: number | string;
  payments: unknown;
  created_at: string;
  updated_at: string;
}

interface PaymentRow {
  id: string;
  amount: number | string;
  paymentMethod?: string;
  payment_method?: string;
  paymentAccountId?: string | null;
  payment_account_id?: string | null;
  paymentAccountLabel?: string | null;
  paidAt?: string;
  paid_at?: string;
  referenceNumber?: string | null;
  reference_number?: string | null;
  notes: string | null;
  status: "active" | "voided";
}

interface ProfitLossRow {
  currency: string;
  report_start_date: string;
  report_end_date: string;
  branch_id: string | null;
  net_sales_revenue: number | string;
  cost_of_goods_sold: number | string;
  gross_profit: number | string;
  gross_margin: number | string;
  operating_expenses: number | string;
  operating_profit: number | string;
  other_income: number | string;
  other_expenses: number | string;
  net_profit_before_tax: number | string;
  net_profit_margin: number | string;
  outstanding_expenses: number | string;
  actual_cash_payments: number | string;
  unallocated_business_wide_expenses: number | string;
  legacy_operating_expenses: number | string;
  transaction_count: number | string;
  generated_at: string;
}

function ready(storeId: string) {
  if (!isSupabaseConfigured || !supabase) return "Connect this shop to Supabase to use financial management.";
  if (!isSupabaseUuid(storeId)) return "A provisioned shop is required for financial management.";
  return undefined;
}

function numberValue(value: number | string | null | undefined) {
  const result = Number(value ?? 0);
  return Number.isFinite(result) ? result : 0;
}

function mapPayment(value: PaymentRow): FinancialExpensePayment {
  return {
    id: value.id,
    amount: numberValue(value.amount),
    paymentMethod: (value.paymentMethod ?? value.payment_method ?? "cash") as OperatingExpensePaymentMethod,
    paymentAccountId: value.paymentAccountId ?? value.payment_account_id ?? undefined,
    paymentAccountLabel: value.paymentAccountLabel ?? undefined,
    paidAt: value.paidAt ?? value.paid_at ?? "",
    referenceNumber: value.referenceNumber ?? value.reference_number ?? undefined,
    notes: value.notes ?? undefined,
    status: value.status
  };
}

function mapExpense(row: ExpenseRow): FinancialExpense {
  let rawPayments: PaymentRow[] = [];
  if (Array.isArray(row.payments)) rawPayments = row.payments as PaymentRow[];
  return {
    id: row.id,
    storeId: row.store_id,
    branchId: row.branch_id ?? undefined,
    branchName: row.branch_name ?? undefined,
    categoryId: row.category_id,
    categoryName: row.category_name,
    categoryType: row.category_type,
    title: row.title,
    description: row.description ?? undefined,
    amount: numberValue(row.amount),
    currency: row.currency,
    incurredOn: row.incurred_on,
    accountingPeriod: row.accounting_period,
    dueDate: row.due_date ?? undefined,
    paymentStatus: row.payment_status,
    recipient: row.recipient ?? undefined,
    referenceNumber: row.reference_number ?? undefined,
    notes: row.notes ?? undefined,
    paidAmount: numberValue(row.paid_amount),
    outstandingAmount: numberValue(row.outstanding_amount),
    payments: rawPayments.map(mapPayment),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export async function listExpenseCategories(storeId: string): Promise<ServiceResult<FinancialExpenseCategory[]>> {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("list_expense_categories", { target_store_id: storeId });
  if (error) return { error: error.message };
  return {
    data: ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      storeId: String(row.store_id),
      name: String(row.name),
      description: typeof row.description === "string" ? row.description : undefined,
      categoryType: row.category_type as FinancialCategoryType,
      isSystem: Boolean(row.is_system),
      isActive: Boolean(row.is_active)
    }))
  };
}

export async function listExpenses(
  storeId: string,
  options: { branchId?: string; startDate?: string; endDate?: string; categoryId?: string; includeVoided?: boolean } = {}
): Promise<ServiceResult<FinancialExpense[]>> {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("list_expenses", {
    target_store_id: storeId,
    target_branch_id: options.branchId && isSupabaseUuid(options.branchId) ? options.branchId : null,
    start_date: options.startDate ?? null,
    end_date: options.endDate ?? null,
    target_category_id: options.categoryId && isSupabaseUuid(options.categoryId) ? options.categoryId : null,
    include_voided: options.includeVoided ?? false
  });
  if (error) return { error: error.message };
  return { data: ((data ?? []) as ExpenseRow[]).map(mapExpense) };
}

export async function saveExpense(
  storeId: string,
  input: {
    id?: string;
    branchId?: string;
    categoryId: string;
    title: string;
    description?: string;
    amount: number;
    incurredOn: string;
    dueDate?: string;
    recipient?: string;
    referenceNumber?: string;
    notes?: string;
  }
): Promise<ServiceResult<string>> {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("save_expense", {
    target_store_id: storeId,
    target_expense_id: input.id ?? null,
    target_branch_id: input.branchId && isSupabaseUuid(input.branchId) ? input.branchId : null,
    target_category_id: input.categoryId,
    expense_title: input.title,
    expense_description: input.description ?? null,
    expense_amount: input.amount,
    expense_incurred_on: input.incurredOn,
    expense_due_date: input.dueDate || null,
    expense_recipient: input.recipient ?? null,
    expense_reference: input.referenceNumber ?? null,
    expense_notes: input.notes ?? null
  });
  return error ? { error: error.message } : { data: data as string };
}

export async function recordExpensePayment(
  storeId: string,
  input: {
    expenseId: string;
    amount: number;
    method: OperatingExpensePaymentMethod;
    paymentAccountId?: string;
    paidAt?: string;
    referenceNumber?: string;
    notes?: string;
  }
): Promise<ServiceResult<string>> {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("record_expense_payment", {
    target_store_id: storeId,
    target_expense_id: input.expenseId,
    payment_amount: input.amount,
    payment_method_value: input.method,
    payment_account_id_value: input.paymentAccountId ?? null,
    payment_paid_at: input.paidAt ?? new Date().toISOString(),
    payment_reference: input.referenceNumber ?? null,
    payment_notes: input.notes ?? null
  });
  return error ? { error: error.message } : { data: data as string };
}

export async function voidExpense(storeId: string, expenseId: string, reason: string) {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { error } = await supabase!.rpc("void_expense", {
    target_store_id: storeId,
    target_expense_id: expenseId,
    reason_value: reason
  });
  return error ? { error: error.message } : {};
}

export async function voidExpensePayment(storeId: string, paymentId: string, reason: string) {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { error } = await supabase!.rpc("void_expense_payment", {
    target_store_id: storeId,
    target_payment_id: paymentId,
    reason_value: reason
  });
  return error ? { error: error.message } : {};
}

export async function saveExpenseCategory(
  storeId: string,
  input: { id?: string; name: string; description?: string; categoryType: FinancialCategoryType; isActive: boolean }
) {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("save_expense_category", {
    target_store_id: storeId,
    target_category_id: input.id ?? null,
    category_name: input.name,
    category_description: input.description ?? null,
    target_category_type: input.categoryType,
    category_is_active: input.isActive
  });
  return error ? { error: error.message } : { data: data as string };
}

export async function getFinancialProfitLoss(
  storeId: string,
  startDate: string,
  endDate: string,
  branchId?: string
): Promise<ServiceResult<FinancialProfitLoss>> {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("get_financial_profit_loss", {
    target_store_id: storeId,
    start_date: startDate,
    end_date: endDate,
    target_branch_id: branchId && isSupabaseUuid(branchId) ? branchId : null
  });
  if (error) return { error: error.message };
  const row = ((data ?? []) as ProfitLossRow[])[0];
  if (!row) return { error: "Profit & Loss report returned no data." };
  return {
    data: {
      currency: row.currency,
      startDate: row.report_start_date,
      endDate: row.report_end_date,
      branchId: row.branch_id ?? undefined,
      netSalesRevenue: numberValue(row.net_sales_revenue),
      costOfGoodsSold: numberValue(row.cost_of_goods_sold),
      grossProfit: numberValue(row.gross_profit),
      grossMargin: numberValue(row.gross_margin),
      operatingExpenses: numberValue(row.operating_expenses),
      operatingProfit: numberValue(row.operating_profit),
      otherIncome: numberValue(row.other_income),
      otherExpenses: numberValue(row.other_expenses),
      netProfitBeforeTax: numberValue(row.net_profit_before_tax),
      netProfitMargin: numberValue(row.net_profit_margin),
      outstandingExpenses: numberValue(row.outstanding_expenses),
      actualCashPayments: numberValue(row.actual_cash_payments),
      unallocatedBusinessWideExpenses: numberValue(row.unallocated_business_wide_expenses),
      legacyOperatingExpenses: numberValue(row.legacy_operating_expenses),
      transactionCount: numberValue(row.transaction_count),
      generatedAt: row.generated_at
    }
  };
}

export async function getStoreFinancialSettings(storeId: string): Promise<ServiceResult<{ currency: string; premisesType: string }>> {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("get_store_financial_settings", { target_store_id: storeId });
  if (error) return { error: error.message };
  const row = ((data ?? []) as Array<{ currency: string; premises_type: string }>)[0];
  return row ? { data: { currency: row.currency, premisesType: row.premises_type } } : { error: "Shop settings were not found." };
}

export async function updatePremisesType(storeId: string, premisesType: string) {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { error } = await supabase!.rpc("update_store_financial_settings", {
    target_store_id: storeId,
    premises_value: premisesType
  });
  return error ? { error: error.message } : {};
}

export async function listRecurringExpenseTemplates(storeId: string): Promise<ServiceResult<RecurringExpenseTemplate[]>> {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("list_recurring_expense_templates", { target_store_id: storeId });
  if (error) return { error: error.message };
  return {
    data: ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      storeId: String(row.store_id),
      branchId: typeof row.branch_id === "string" ? row.branch_id : undefined,
      branchName: typeof row.branch_name === "string" ? row.branch_name : undefined,
      categoryId: String(row.category_id),
      categoryName: String(row.category_name),
      title: String(row.title),
      amount: numberValue(row.amount as number | string),
      currency: String(row.currency),
      frequency: row.frequency as RecurrenceFrequency,
      startDate: String(row.start_date),
      endDate: typeof row.end_date === "string" ? row.end_date : undefined,
      nextGenerationDate: String(row.next_generation_date),
      isActive: Boolean(row.is_active)
    }))
  };
}

export async function saveRecurringExpenseTemplate(
  storeId: string,
  input: {
    id?: string;
    branchId?: string;
    categoryId: string;
    title: string;
    description?: string;
    amount: number;
    frequency: RecurrenceFrequency;
    startDate: string;
    endDate?: string;
    isActive: boolean;
  }
) {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("save_recurring_expense_template", {
    target_store_id: storeId,
    target_template_id: input.id ?? null,
    target_branch_id: input.branchId && isSupabaseUuid(input.branchId) ? input.branchId : null,
    target_category_id: input.categoryId,
    template_title: input.title,
    template_description: input.description ?? null,
    template_amount: input.amount,
    frequency_value: input.frequency,
    template_start_date: input.startDate,
    template_end_date: input.endDate || null,
    template_is_active: input.isActive
  });
  return error ? { error: error.message } : { data: data as string };
}

export async function generateRecurringExpenses(storeId: string, throughDate: string) {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("generate_recurring_expenses", {
    target_store_id: storeId,
    through_date: throughDate
  });
  return error ? { error: error.message } : { data: numberValue(data as number | string) };
}

export async function listFinancialAudit(storeId: string, limit = 100) {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("list_financial_audit", {
    target_store_id: storeId,
    result_limit: limit
  });
  return error ? { error: error.message } : { data: (data ?? []) as Array<Record<string, unknown>> };
}

export async function listBusinessTargets(storeId: string): Promise<ServiceResult<BusinessTarget[]>> {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("list_business_targets", {
    target_store_id: storeId,
    target_branch_id: null
  });
  if (error) return { error: error.message };
  return {
    data: ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      storeId: String(row.store_id),
      branchId: typeof row.branch_id === "string" ? row.branch_id : undefined,
      branchName: typeof row.branch_name === "string" ? row.branch_name : undefined,
      targetType: row.target_type as BusinessTargetType,
      targetAmount: numberValue(row.target_amount as number | string),
      currency: String(row.currency),
      periodStart: String(row.period_start),
      periodEnd: String(row.period_end),
      achievedAmount: numberValue(row.achieved_amount as number | string),
      progressPercent: numberValue(row.progress_percent as number | string),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    }))
  };
}

export async function saveBusinessTarget(
  storeId: string,
  input: { branchId?: string; targetType: BusinessTargetType; targetAmount: number; periodStart: string; periodEnd: string }
) {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("save_business_target", {
    target_store_id: storeId,
    target_branch_id: input.branchId && isSupabaseUuid(input.branchId) ? input.branchId : null,
    target_type_value: input.targetType,
    target_amount_value: input.targetAmount,
    period_start_value: input.periodStart,
    period_end_value: input.periodEnd
  });
  return error ? { error: error.message } : { data: data as string };
}

export async function listBusinessCalculations(storeId: string): Promise<ServiceResult<BusinessCalculation[]>> {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("list_business_calculations", {
    target_store_id: storeId,
    result_limit: 100
  });
  if (error) return { error: error.message };
  return {
    data: ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      storeId: String(row.store_id),
      calculationType: String(row.calculation_type),
      calculationName: String(row.calculation_name),
      inputs: row.inputs as BusinessCalculation["inputs"],
      results: row.results as BusinessCalculation["results"],
      currency: String(row.currency),
      notes: typeof row.notes === "string" ? row.notes : undefined,
      createdAt: String(row.created_at)
    }))
  };
}

export async function saveBusinessCalculation(
  storeId: string,
  input: Omit<BusinessCalculation, "id" | "storeId" | "currency" | "createdAt">
) {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("save_business_calculation", {
    target_store_id: storeId,
    calculation_type_value: input.calculationType,
    calculation_name_value: input.calculationName,
    inputs_value: input.inputs,
    results_value: input.results,
    notes_value: input.notes ?? null
  });
  return error ? { error: error.message } : { data: data as string };
}

/**
 * Unified expense deduction (accrual + legacy - other income), the same
 * source Finances P&L uses. Requires the U1 migration; callers fall back
 * to getFinancialProfitLoss pre-migration.
 */
export async function getUnifiedExpenseTotals(
  storeId: string,
  startDate: string,
  endDate: string,
  branchId?: string
): Promise<ServiceResult<UnifiedExpenseTotals>> {
  const unavailable = ready(storeId);
  if (unavailable) return { skippedReason: unavailable };
  const { data, error } = await supabase!.rpc("get_unified_expense_totals", {
    target_store_id: storeId,
    start_date: startDate,
    end_date: endDate,
    target_branch_id: branchId && isSupabaseUuid(branchId) ? branchId : null
  });
  if (error) return { error: error.message };
  const row = ((data ?? []) as Array<Record<string, number | string>>)[0];
  if (!row) return { error: "Unified expense totals returned no data." };
  return {
    data: unifiedExpenseTotals({
      legacyOperating: numberValue(row.legacy_operating),
      accrualOperating: numberValue(row.accrual_operating),
      accrualOther: numberValue(row.accrual_other),
      otherIncome: numberValue(row.other_income)
    })
  };
}
