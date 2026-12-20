import { isSupabaseUuid } from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";
import type {
  DigitalPaymentMethod,
  OperatingExpense,
  OperatingExpenseCategory,
  OperatingExpensePaymentMethod,
  StorePaymentAccount,
  Supplier,
  WalletReconciliation
} from "../types/pos";

const paymentMethods: DigitalPaymentMethod[] = [
  "mmqr",
  "kbzpay",
  "wavepay",
  "aya_pay",
  "cb_pay",
  "bank_transfer"
];

interface SupplierRow {
  id: string;
  store_id: string;
  name: string;
  contact_name: string | null;
  phone: string | null;
  address: string | null;
  note: string | null;
  is_active: boolean;
  payable_balance?: number | string | null;
  created_at: string;
  updated_at: string;
}

interface PaymentAccountRow {
  id: string;
  store_id?: string;
  branch_id: string | null;
  method: string;
  label: string;
  account_reference: string | null;
  qr_payload: string | null;
  is_default: boolean;
  is_active?: boolean;
  created_at?: string;
  updated_at?: string;
}

interface WalletReconciliationRow {
  payment_account_id: string;
  label: string;
  method: string;
  expected_amount: number | string;
  actual_amount: number | string | null;
  variance: number | string | null;
  note: string | null;
  reconciled_at: string | null;
}

interface OperatingExpenseRow {
  id: string;
  store_id: string;
  branch_id: string;
  branch_name: string | null;
  expense_date: string;
  category: string;
  description: string;
  amount: number | string;
  payment_method: string;
  payment_account_id: string | null;
  payment_account_label: string | null;
  cash_shift_id?: string | null;
  reference: string | null;
  note: string | null;
  status: string;
  created_at: string;
  recorded_by: string | null;
  recorded_by_member_id?: string | null;
  voided_at: string | null;
  voided_by_member_id?: string | null;
  void_reason: string | null;
}

export interface SaveSupplierInput {
  id?: string;
  name: string;
  contactName?: string;
  phone?: string;
  address?: string;
  note?: string;
  isActive?: boolean;
}

export interface SavePaymentAccountInput {
  id?: string;
  branchId?: string;
  method: DigitalPaymentMethod;
  label: string;
  accountReference?: string;
  qrPayload?: string;
  isDefault?: boolean;
  isActive?: boolean;
}

export interface RecordOperatingExpenseInput {
  branchId: string;
  expenseDate: string;
  category: OperatingExpenseCategory;
  description: string;
  amount: number;
  paymentMethod: OperatingExpensePaymentMethod;
  paymentAccountId?: string;
  reference?: string;
  note?: string;
}

function unavailable(storeId: string) {
  return !isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId);
}

function isDigitalPaymentMethod(value: string): value is DigitalPaymentMethod {
  return paymentMethods.includes(value as DigitalPaymentMethod);
}

function isOperatingExpensePaymentMethod(value: string): value is OperatingExpensePaymentMethod {
  return value === "cash" || value === "external" || isDigitalPaymentMethod(value);
}

const expenseCategories: OperatingExpenseCategory[] = [
  "rent",
  "staff",
  "utilities",
  "transport",
  "supplies",
  "marketing",
  "repairs",
  "tax_fees",
  "other"
];

function isOperatingExpenseCategory(value: string): value is OperatingExpenseCategory {
  return expenseCategories.includes(value as OperatingExpenseCategory);
}

function mapSupplier(row: SupplierRow): Supplier {
  return {
    id: row.id,
    storeId: row.store_id,
    name: row.name,
    contactName: row.contact_name ?? undefined,
    phone: row.phone ?? undefined,
    address: row.address ?? undefined,
    note: row.note ?? undefined,
    isActive: row.is_active,
    payableBalance:
      row.payable_balance === undefined || row.payable_balance === null ? undefined : Number(row.payable_balance),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapPaymentAccount(row: PaymentAccountRow, storeId: string): StorePaymentAccount | undefined {
  if (!isDigitalPaymentMethod(row.method)) {
    return undefined;
  }

  return {
    id: row.id,
    storeId: row.store_id ?? storeId,
    branchId: row.branch_id ?? undefined,
    method: row.method,
    label: row.label,
    accountReference: row.account_reference ?? undefined,
    qrPayload: row.qr_payload ?? undefined,
    isDefault: Boolean(row.is_default),
    isActive: row.is_active ?? true,
    createdAt: row.created_at ?? "",
    updatedAt: row.updated_at ?? ""
  };
}

function mapReconciliation(row: WalletReconciliationRow): WalletReconciliation | undefined {
  if (!isDigitalPaymentMethod(row.method)) {
    return undefined;
  }

  return {
    paymentAccountId: row.payment_account_id,
    label: row.label,
    method: row.method,
    expectedAmount: Number(row.expected_amount ?? 0),
    actualAmount: row.actual_amount === null ? undefined : Number(row.actual_amount),
    variance: row.variance === null ? undefined : Number(row.variance),
    note: row.note ?? undefined,
    reconciledAt: row.reconciled_at ?? undefined
  };
}

function mapOperatingExpense(row: OperatingExpenseRow): OperatingExpense | undefined {
  if (!isOperatingExpensePaymentMethod(row.payment_method) || !isOperatingExpenseCategory(row.category)) {
    return undefined;
  }

  return {
    id: row.id,
    storeId: row.store_id,
    branchId: row.branch_id,
    branchName: row.branch_name ?? undefined,
    expenseDate: row.expense_date,
    category: row.category,
    description: row.description,
    amount: Number(row.amount ?? 0),
    paymentMethod: row.payment_method,
    paymentAccountId: row.payment_account_id ?? undefined,
    paymentAccountLabel: row.payment_account_label ?? undefined,
    cashShiftId: row.cash_shift_id ?? undefined,
    reference: row.reference ?? undefined,
    note: row.note ?? undefined,
    status: row.status === "voided" ? "voided" : "active",
    createdAt: row.created_at,
    recordedBy: row.recorded_by ?? undefined,
    recordedByMemberId: row.recorded_by_member_id ?? undefined,
    voidedAt: row.voided_at ?? undefined,
    voidedByMemberId: row.voided_by_member_id ?? undefined,
    voidReason: row.void_reason ?? undefined
  };
}

export async function listStoreSuppliers(storeId: string) {
  if (unavailable(storeId)) {
    return { skippedReason: "Connect this shop to Supabase to manage suppliers." };
  }

  const { data, error } = await supabase!.rpc("list_store_suppliers", { target_store_id: storeId });
  if (error) {
    return { error: error.message };
  }

  return { suppliers: ((data ?? []) as SupplierRow[]).map(mapSupplier) };
}

export async function saveStoreSupplier(storeId: string, input: SaveSupplierInput) {
  if (unavailable(storeId)) {
    return { skippedReason: "Connect this shop to Supabase to manage suppliers." };
  }

  const { data, error } = await supabase!.rpc("save_store_supplier", {
    target_store_id: storeId,
    target_supplier_id: input.id && isSupabaseUuid(input.id) ? input.id : null,
    supplier_name: input.name.trim(),
    supplier_contact_name: input.contactName?.trim() || null,
    supplier_phone: input.phone?.trim() || null,
    supplier_address: input.address?.trim() || null,
    supplier_note: input.note?.trim() || null,
    supplier_is_active: input.isActive ?? true
  });

  return error ? { error: error.message } : { supplierId: data as string | undefined };
}

export async function retireStoreSupplier(storeId: string, supplierId: string) {
  if (unavailable(storeId) || !isSupabaseUuid(supplierId)) {
    return { skippedReason: "Connect this shop to Supabase to manage suppliers." };
  }

  const { error } = await supabase!.rpc("retire_store_supplier", {
    target_store_id: storeId,
    target_supplier_id: supplierId
  });
  return error ? { error: error.message } : {};
}

export async function listStorePaymentAccounts(storeId: string, branchId?: string) {
  if (unavailable(storeId)) {
    return { skippedReason: "Connect this shop to Supabase to manage payment accounts." };
  }

  const { data, error } = await supabase!.rpc("list_store_payment_accounts", {
    target_store_id: storeId,
    target_branch_id: branchId && isSupabaseUuid(branchId) ? branchId : null
  });
  if (error) {
    return { error: error.message };
  }

  return {
    paymentAccounts: ((data ?? []) as PaymentAccountRow[])
      .map((row) => mapPaymentAccount(row, storeId))
      .filter((account): account is StorePaymentAccount => Boolean(account))
  };
}

export async function listTerminalPaymentAccounts(storeId: string, terminalToken: string) {
  if (unavailable(storeId) || !terminalToken.trim()) {
    return { skippedReason: "A registered cashier terminal is required to load payment accounts." };
  }

  const { data, error } = await supabase!.rpc("get_terminal_payment_accounts", {
    target_store_id: storeId,
    terminal_token: terminalToken
  });
  if (error) {
    return { error: error.message };
  }

  return {
    paymentAccounts: ((data ?? []) as PaymentAccountRow[])
      .map((row) => mapPaymentAccount(row, storeId))
      .filter((account): account is StorePaymentAccount => Boolean(account))
  };
}

export async function saveStorePaymentAccount(storeId: string, input: SavePaymentAccountInput) {
  if (unavailable(storeId)) {
    return { skippedReason: "Connect this shop to Supabase to manage payment accounts." };
  }

  const { data, error } = await supabase!.rpc("save_store_payment_account", {
    target_store_id: storeId,
    target_payment_account_id: input.id && isSupabaseUuid(input.id) ? input.id : null,
    target_branch_id: input.branchId && isSupabaseUuid(input.branchId) ? input.branchId : null,
    payment_method: input.method,
    account_label: input.label.trim(),
    account_reference_value: input.accountReference?.trim() || null,
    qr_payload_value: input.qrPayload?.trim() || null,
    account_is_default: input.isDefault ?? false,
    account_is_active: input.isActive ?? true
  });

  return error ? { error: error.message } : { paymentAccountId: data as string | undefined };
}

export async function retireStorePaymentAccount(storeId: string, paymentAccountId: string) {
  if (unavailable(storeId) || !isSupabaseUuid(paymentAccountId)) {
    return { skippedReason: "Connect this shop to Supabase to manage payment accounts." };
  }

  const { error } = await supabase!.rpc("retire_store_payment_account", {
    target_store_id: storeId,
    target_payment_account_id: paymentAccountId
  });
  return error ? { error: error.message } : {};
}

export async function getWalletReconciliation(storeId: string, branchId: string, businessDate: string) {
  if (unavailable(storeId) || !isSupabaseUuid(branchId)) {
    return { skippedReason: "Choose a connected shop branch to reconcile wallet payments." };
  }

  const { data, error } = await supabase!.rpc("get_wallet_reconciliation", {
    target_store_id: storeId,
    target_branch_id: branchId,
    target_business_date: businessDate
  });
  if (error) {
    return { error: error.message };
  }

  return {
    reconciliations: ((data ?? []) as WalletReconciliationRow[])
      .map(mapReconciliation)
      .filter((row): row is WalletReconciliation => Boolean(row))
  };
}

export async function saveWalletReconciliation(
  storeId: string,
  branchId: string,
  paymentAccountId: string,
  businessDate: string,
  actualAmount: number,
  note?: string
) {
  if (unavailable(storeId) || !isSupabaseUuid(branchId) || !isSupabaseUuid(paymentAccountId)) {
    return { skippedReason: "Choose a connected shop branch and payment account first." };
  }

  const { data, error } = await supabase!.rpc("save_wallet_reconciliation", {
    target_store_id: storeId,
    target_branch_id: branchId,
    target_payment_account_id: paymentAccountId,
    target_business_date: businessDate,
    actual_amount_value: actualAmount,
    reconciliation_note: note?.trim() || null
  });

  return error ? { error: error.message } : { reconciliationId: data as string | undefined };
}

export async function listStoreOperatingExpenses(
  storeId: string,
  options: { branchId?: string; startDate?: string; endDate?: string } = {}
) {
  if (unavailable(storeId)) {
    return { skippedReason: "Connect this shop to Supabase to load the operating expense ledger." };
  }

  const { data, error } = await supabase!.rpc("list_store_operating_expenses", {
    target_store_id: storeId,
    target_branch_id: options.branchId && isSupabaseUuid(options.branchId) ? options.branchId : null,
    start_date: options.startDate || null,
    end_date: options.endDate || null
  });
  if (error) {
    return { error: error.message };
  }

  return {
    expenses: ((data ?? []) as OperatingExpenseRow[])
      .map(mapOperatingExpense)
      .filter((expense): expense is OperatingExpense => Boolean(expense))
  };
}

export async function recordStoreOperatingExpense(storeId: string, input: RecordOperatingExpenseInput) {
  if (unavailable(storeId) || !isSupabaseUuid(input.branchId)) {
    return { skippedReason: "Choose a connected shop branch before recording an expense." };
  }
  if (!input.description.trim() || !input.expenseDate || !Number.isFinite(input.amount) || input.amount <= 0) {
    return { error: "Enter an expense date, description, and amount greater than zero." };
  }
  const { data, error } = await supabase!.rpc("record_store_operating_expense", {
    target_store_id: storeId,
    target_branch_id: input.branchId,
    expense_date_value: input.expenseDate,
    expense_category: input.category,
    expense_description: input.description.trim(),
    expense_amount: input.amount,
    expense_payment_method: input.paymentMethod,
    expense_payment_account_id: input.paymentAccountId && isSupabaseUuid(input.paymentAccountId) ? input.paymentAccountId : null,
    expense_reference: input.reference?.trim() || null,
    expense_note: input.note?.trim() || null
  });

  return error ? { error: error.message } : { expenseId: data as string | undefined };
}

export async function voidStoreOperatingExpense(storeId: string, expenseId: string, reason: string) {
  if (unavailable(storeId) || !isSupabaseUuid(expenseId)) {
    return { skippedReason: "Connect this shop to Supabase before voiding an expense." };
  }
  if (!reason.trim()) {
    return { error: "A void reason is required for the audit trail." };
  }

  const { error } = await supabase!.rpc("void_store_operating_expense", {
    target_store_id: storeId,
    target_expense_id: expenseId,
    void_reason_value: reason.trim()
  });
  return error ? { error: error.message } : {};
}
