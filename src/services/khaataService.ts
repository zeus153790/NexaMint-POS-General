import { isSupabaseUuid } from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";

/**
 * U4a khaata (customer credit) + supplier payable RPCs. Every call is
 * tolerant pre-migration: a missing function returns { unavailable: true }
 * so panels explain instead of breaking, and queued payable/repayment
 * operations stay queued until the migration is applied. Money-moving
 * calls carry a client-generated entry id; the server dedupes on it, so
 * retrying after a network drop never double-posts a ledger entry.
 */

export interface CreditLedgerEntry {
  id: string;
  entryType: string;
  amount: number;
  balanceAfter: number;
  method?: string;
  reference?: string;
  note?: string;
  transactionNumber?: string;
  createdAt: string;
}

export interface PayableLedgerEntry extends CreditLedgerEntry {
  dueDate?: string;
}

export interface KhaataBalance {
  customerId: string;
  name: string;
  phone?: string;
  creditEnabled: boolean;
  creditLimit: number;
  creditBalance: number;
  priceTier?: "retail" | "wholesale";
}

export interface SupplierPayableBalance {
  supplierId: string;
  name: string;
  payableBalance: number;
  oldestDueDate?: string;
}

interface Result<T> {
  data?: T;
  error?: string;
  unavailable?: boolean;
  skippedReason?: string;
}

function isMissingFunction(message: string, fn: string) {
  return message.includes(fn) || message.includes("Could not find the function") || message.includes("PGRST202");
}

function strip<T>(result: Result<unknown>): Result<T> {
  return { error: result.error, unavailable: result.unavailable, skippedReason: result.skippedReason };
}

function unavailableStore(storeId: string) {
  return !isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId);
}

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<Result<T>> {
  const { data, error } = await supabase!.rpc(fn, args);
  if (error) {
    return isMissingFunction(error.message, fn) ? { unavailable: true } : { error: error.message };
  }
  return { data: data as T };
}

interface EntryRow {
  id: string;
  entry_type: string;
  amount: number | string;
  balance_after: number | string;
  method: string | null;
  reference: string | null;
  note: string | null;
  transaction_number?: string | null;
  due_date?: string | null;
  created_at: string;
}

function mapEntry(row: EntryRow): PayableLedgerEntry {
  return {
    id: row.id,
    entryType: row.entry_type,
    amount: Number(row.amount),
    balanceAfter: Number(row.balance_after),
    method: row.method ?? undefined,
    reference: row.reference ?? undefined,
    note: row.note ?? undefined,
    transactionNumber: row.transaction_number ?? undefined,
    dueDate: row.due_date ?? undefined,
    createdAt: row.created_at
  };
}

export async function setCustomerCredit(
  storeId: string,
  customerId: string,
  creditEnabled: boolean,
  creditLimit: number
): Promise<Result<null>> {
  if (unavailableStore(storeId) || !isSupabaseUuid(customerId)) return { unavailable: true };
  return rpc("set_customer_credit", {
    target_store_id: storeId,
    target_customer_id: customerId,
    credit_enabled_value: creditEnabled,
    credit_limit_value: creditLimit
  });
}

export async function listKhaataBalances(storeId: string): Promise<Result<KhaataBalance[]>> {
  if (unavailableStore(storeId)) return { unavailable: true };
  const result = await rpc<Array<Record<string, unknown>>>("list_khaata_balances", { target_store_id: storeId });
  if (!result.data) return strip(result);
  return {
    data: result.data.map((row) => ({
      customerId: String(row.customer_id),
      name: String(row.name),
      phone: (row.phone as string | null) ?? undefined,
      creditEnabled: Boolean(row.credit_enabled),
      creditLimit: Number(row.credit_limit ?? 0),
      creditBalance: Number(row.credit_balance ?? 0),
      priceTier: row.price_tier === "wholesale" ? "wholesale" : "retail"
    }))
  };
}

export async function listCustomerCreditStatement(
  storeId: string,
  customerId: string
): Promise<Result<CreditLedgerEntry[]>> {
  if (unavailableStore(storeId) || !isSupabaseUuid(customerId)) return { unavailable: true };
  const result = await rpc<EntryRow[]>("list_customer_credit_statement", {
    target_store_id: storeId,
    target_customer_id: customerId,
    row_limit: 200
  });
  return result.data ? { data: result.data.map(mapEntry) } : strip(result);
}

export interface RepaymentInput {
  storeId: string;
  customerId: string;
  amount: number;
  method: string;
  reference?: string;
  note?: string;
  clientEntryId: string;
}

export async function recordCustomerRepayment(input: RepaymentInput): Promise<Result<number>> {
  if (unavailableStore(input.storeId) || !isSupabaseUuid(input.customerId)) return { unavailable: true };
  const result = await rpc<number | string>("record_customer_repayment", {
    target_store_id: input.storeId,
    target_customer_id: input.customerId,
    repayment_amount: input.amount,
    repayment_method: input.method,
    repayment_reference: input.reference?.trim() || null,
    repayment_note: input.note?.trim() || null,
    client_entry_id: input.clientEntryId
  });
  return result.data === undefined ? strip(result) : { data: Number(result.data) };
}

export async function recordTerminalCustomerRepayment(
  input: RepaymentInput & { terminalToken: string }
): Promise<Result<number>> {
  if (unavailableStore(input.storeId) || !isSupabaseUuid(input.customerId) || !input.terminalToken) {
    return { unavailable: true };
  }
  const result = await rpc<number | string>("record_terminal_customer_repayment", {
    target_store_id: input.storeId,
    terminal_token: input.terminalToken,
    target_customer_id: input.customerId,
    repayment_amount: input.amount,
    repayment_method: input.method,
    repayment_reference: input.reference?.trim() || null,
    client_entry_id: input.clientEntryId
  });
  return result.data === undefined ? strip(result) : { data: Number(result.data) };
}

export interface PayableChargeInput {
  storeId: string;
  supplierId: string;
  amount: number;
  paidNow?: number;
  paidMethod?: string;
  dueDate?: string;
  reference?: string;
  note?: string;
  clientEntryId: string;
}

export async function recordSupplierPayable(input: PayableChargeInput): Promise<Result<number>> {
  if (unavailableStore(input.storeId) || !isSupabaseUuid(input.supplierId)) return { unavailable: true };
  const result = await rpc<number | string>("record_supplier_payable", {
    target_store_id: input.storeId,
    target_supplier_id: input.supplierId,
    payable_amount: input.amount,
    paid_now_amount: input.paidNow ?? 0,
    paid_now_method: input.paidMethod ?? "cash",
    payable_due_date: input.dueDate || null,
    payable_reference: input.reference?.trim() || null,
    payable_note: input.note?.trim() || null,
    client_entry_id: input.clientEntryId
  });
  return result.data === undefined ? strip(result) : { data: Number(result.data) };
}

export async function recordSupplierPayment(input: {
  storeId: string;
  supplierId: string;
  amount: number;
  method: string;
  reference?: string;
  note?: string;
  clientEntryId: string;
}): Promise<Result<number>> {
  if (unavailableStore(input.storeId) || !isSupabaseUuid(input.supplierId)) return { unavailable: true };
  const result = await rpc<number | string>("record_supplier_payment", {
    target_store_id: input.storeId,
    target_supplier_id: input.supplierId,
    payment_amount: input.amount,
    payment_method: input.method,
    payment_reference: input.reference?.trim() || null,
    payment_note: input.note?.trim() || null,
    client_entry_id: input.clientEntryId
  });
  return result.data === undefined ? strip(result) : { data: Number(result.data) };
}

export async function listSupplierPayableBalances(storeId: string): Promise<Result<SupplierPayableBalance[]>> {
  if (unavailableStore(storeId)) return { unavailable: true };
  const result = await rpc<Array<Record<string, unknown>>>("list_supplier_payable_balances", {
    target_store_id: storeId
  });
  if (!result.data) return strip(result);
  return {
    data: result.data.map((row) => ({
      supplierId: String(row.supplier_id),
      name: String(row.name),
      payableBalance: Number(row.payable_balance ?? 0),
      oldestDueDate: (row.oldest_due_date as string | null) ?? undefined
    }))
  };
}

export async function listSupplierPayableStatement(
  storeId: string,
  supplierId: string
): Promise<Result<PayableLedgerEntry[]>> {
  if (unavailableStore(storeId) || !isSupabaseUuid(supplierId)) return { unavailable: true };
  const result = await rpc<EntryRow[]>("list_supplier_payable_statement", {
    target_store_id: storeId,
    target_supplier_id: supplierId,
    row_limit: 500
  });
  return result.data ? { data: result.data.map(mapEntry) } : strip(result);
}
