import { isSupabaseUuid } from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";
import type { CashShift, OperatingExpenseCategory } from "../types/pos";

interface CashShiftRow {
  id: string;
  store_id: string;
  branch_id?: string | null;
  branch_name?: string | null;
  member_id: string;
  cashier_name: string;
  terminal_label?: string | null;
  opened_at: string;
  opening_float: number | string;
  expected_cash: number | string | null;
  counted_cash?: number | string | null;
  variance?: number | string | null;
  note: string | null;
  closed_at?: string | null;
}

interface CashDrawerExpenseMutationRow {
  expense_id: string;
  expected_cash: number | string;
}

interface CashDrawerExpenseListRow {
  id: string;
  expense_date: string;
  category: string;
  description: string;
  amount: number | string;
  reference: string | null;
  note: string | null;
  created_at: string;
}

const drawerExpenseCategories: OperatingExpenseCategory[] = [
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

export interface CashDrawerExpense {
  id: string;
  expenseDate: string;
  category: OperatingExpenseCategory;
  description: string;
  amount: number;
  reference?: string;
  note?: string;
  createdAt: string;
}

export interface RecordCashDrawerExpenseInput {
  category: OperatingExpenseCategory;
  description: string;
  amount: number;
  reference?: string;
  note?: string;
}

function numberOrUndefined(value: number | string | null | undefined) {
  return value === null || value === undefined ? undefined : Number(value);
}

function mapCashDrawerExpense(row: CashDrawerExpenseListRow): CashDrawerExpense | undefined {
  if (!drawerExpenseCategories.includes(row.category as OperatingExpenseCategory)) {
    return undefined;
  }

  return {
    id: row.id,
    expenseDate: row.expense_date,
    category: row.category as OperatingExpenseCategory,
    description: row.description,
    amount: Number(row.amount ?? 0),
    reference: row.reference ?? undefined,
    note: row.note ?? undefined,
    createdAt: row.created_at
  };
}

function mapCashShift(row: CashShiftRow): CashShift {
  return {
    id: row.id,
    storeId: row.store_id,
    branchId: row.branch_id ?? undefined,
    branchName: row.branch_name ?? undefined,
    cashierMemberId: row.member_id,
    cashierName: row.cashier_name,
    terminalLabel: row.terminal_label ?? undefined,
    openedAt: row.opened_at,
    openingFloat: Number(row.opening_float ?? 0),
    status: row.closed_at ? "closed" : "open",
    expectedCash: numberOrUndefined(row.expected_cash),
    countedCash: numberOrUndefined(row.counted_cash),
    variance: numberOrUndefined(row.variance),
    note: row.note ?? undefined,
    closedAt: row.closed_at ?? undefined
  };
}

export async function listStoreCashShifts(
  storeId: string,
  options: { branchId?: string; terminalToken?: string; includeClosed?: boolean } = {}
) {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId)) {
    return { skippedReason: "Connect this shop to Supabase to view shared cash shifts." };
  }
  const { data, error } = await supabase.rpc("list_store_cash_shifts", {
    target_store_id: storeId,
    target_branch_id: options.branchId || null,
    terminal_token: options.terminalToken || null,
    include_closed: options.includeClosed ?? false
  });
  if (error) {
    return { error: error.message };
  }
  return { shifts: ((data ?? []) as CashShiftRow[]).map(mapCashShift) };
}

function unsupported(storeId: string, terminalToken: string) {
  return !isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId) || !terminalToken;
}

export async function getActiveCashShift(storeId: string, terminalToken: string) {
  if (unsupported(storeId, terminalToken)) {
    return { skippedReason: "Cash shifts are available after this terminal is connected to Supabase." };
  }
  const { data, error } = await supabase!.rpc("get_active_cash_shift", {
    target_store_id: storeId,
    terminal_token: terminalToken
  });
  if (error) {
    return { error: error.message };
  }
  const row = Array.isArray(data) ? data[0] : data;
  return { shift: row ? mapCashShift(row as CashShiftRow) : undefined };
}

export async function openCashShift(storeId: string, terminalToken: string, openingFloat: number, note?: string) {
  if (unsupported(storeId, terminalToken)) {
    return { skippedReason: "Cash shifts are available after this terminal is connected to Supabase." };
  }
  const { data, error } = await supabase!.rpc("open_cash_shift", {
    target_store_id: storeId,
    terminal_token: terminalToken,
    opening_float_value: openingFloat,
    opening_note: note?.trim() || null
  });
  if (error) {
    return { error: error.message };
  }
  const row = Array.isArray(data) ? data[0] : data;
  return { shift: row ? mapCashShift(row as CashShiftRow) : undefined };
}

export async function closeCashShift(
  storeId: string,
  shiftId: string,
  terminalToken: string,
  countedCash: number,
  note?: string
) {
  if (unsupported(storeId, terminalToken) || !isSupabaseUuid(shiftId)) {
    return { skippedReason: "Cash shifts are available after this terminal is connected to Supabase." };
  }
  const { data, error } = await supabase!.rpc("close_cash_shift", {
    target_store_id: storeId,
    target_shift_id: shiftId,
    terminal_token: terminalToken,
    counted_cash_value: countedCash,
    close_note: note?.trim() || null
  });
  if (error) {
    return { error: error.message };
  }
  const row = Array.isArray(data) ? data[0] : data;
  return { shift: row ? mapCashShift(row as CashShiftRow) : undefined };
}

export async function recordCashDrawerExpense(
  storeId: string,
  terminalToken: string,
  input: RecordCashDrawerExpenseInput
) {
  if (unsupported(storeId, terminalToken) || !terminalToken.trim()) {
    return { skippedReason: "A connected manager terminal and open cash shift are required for a drawer payout." };
  }
  if (!input.description.trim() || !Number.isFinite(input.amount) || input.amount <= 0) {
    return { error: "Enter a payout description and amount greater than zero." };
  }

  const { data, error } = await supabase!.rpc("record_terminal_cash_drawer_expense", {
    target_store_id: storeId,
    terminal_token: terminalToken,
    expense_category: input.category,
    expense_description: input.description.trim(),
    expense_amount: input.amount,
    expense_reference: input.reference?.trim() || null,
    expense_note: input.note?.trim() || null
  });
  if (error) {
    return { error: error.message };
  }

  const row = (Array.isArray(data) ? data[0] : data) as CashDrawerExpenseMutationRow | null;
  return {
    expenseId: row?.expense_id,
    expectedCash: row ? Number(row.expected_cash) : undefined
  };
}

export async function listCashDrawerExpenses(storeId: string, terminalToken: string) {
  if (unsupported(storeId, terminalToken)) {
    return { skippedReason: "A connected manager terminal and open cash shift are required for drawer payouts." };
  }

  const { data, error } = await supabase!.rpc("list_terminal_cash_drawer_expenses", {
    target_store_id: storeId,
    terminal_token: terminalToken
  });
  if (error) {
    return { error: error.message };
  }

  return {
    payouts: ((data ?? []) as CashDrawerExpenseListRow[])
      .map(mapCashDrawerExpense)
      .filter((expense): expense is CashDrawerExpense => Boolean(expense))
  };
}

export async function reverseCashDrawerExpense(
  storeId: string,
  terminalToken: string,
  expenseId: string,
  reason: string
) {
  if (unsupported(storeId, terminalToken) || !isSupabaseUuid(expenseId)) {
    return { skippedReason: "A connected manager terminal, open cash shift, and valid payout are required to return drawer cash." };
  }
  if (!reason.trim()) {
    return { error: "Enter why the cash was returned before reversing this payout." };
  }

  const { data, error } = await supabase!.rpc("reverse_terminal_cash_drawer_expense", {
    target_store_id: storeId,
    terminal_token: terminalToken,
    target_expense_id: expenseId,
    void_reason_value: reason.trim()
  });
  if (error) {
    return { error: error.message };
  }

  const row = (Array.isArray(data) ? data[0] : data) as CashDrawerExpenseMutationRow | null;
  return {
    expenseId: row?.expense_id,
    expectedCash: row ? Number(row.expected_cash) : undefined
  };
}

export interface CashDrawerCashIn {
  id: string;
  amount: number;
  description: string;
  reference?: string;
  note?: string;
  createdAt: string;
}

/** Manager cash-in (float/change added mid-shift). U1 migration RPC. */
export async function recordCashDrawerCashIn(
  storeId: string,
  terminalToken: string,
  input: { amount: number; description: string; reference?: string; note?: string }
) {
  if (unsupported(storeId, terminalToken) || !terminalToken.trim()) {
    return { skippedReason: "A connected manager terminal and open cash shift are required for cash in." };
  }
  if (!input.description.trim() || !Number.isFinite(input.amount) || input.amount <= 0) {
    return { error: "Enter a cash-in reason and amount greater than zero." };
  }
  const { data, error } = await supabase!.rpc("record_terminal_cash_in", {
    target_store_id: storeId,
    terminal_token: terminalToken,
    cash_in_amount: input.amount,
    cash_in_description: input.description.trim(),
    cash_in_reference: input.reference?.trim() || null,
    cash_in_note: input.note?.trim() || null
  });
  if (error) return { error: error.message };
  const row = (Array.isArray(data) ? data[0] : data) as { event_id: string; expected_cash: number | string } | null;
  return { eventId: row?.event_id, expectedCash: row ? Number(row.expected_cash) : undefined };
}

export async function listCashDrawerCashIns(storeId: string, terminalToken: string) {
  if (unsupported(storeId, terminalToken)) {
    return { skippedReason: "A connected manager terminal and open cash shift are required for cash in." };
  }
  const { data, error } = await supabase!.rpc("list_terminal_cash_ins", {
    target_store_id: storeId,
    terminal_token: terminalToken
  });
  if (error) return { error: error.message };
  return {
    cashIns: ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      amount: Number(row.amount ?? 0),
      description: String(row.description ?? ""),
      reference: typeof row.reference === "string" ? row.reference : undefined,
      note: typeof row.note === "string" ? row.note : undefined,
      createdAt: String(row.created_at ?? "")
    })) as CashDrawerCashIn[]
  };
}

/** Owner cash shift (Batch C): the owner sells on their own shift. */
export interface OwnerCashShift {
  id: string;
  storeId: string;
  branchId?: string;
  branchName?: string;
  openedAt: string;
  openingFloat: number;
  expectedCash?: number;
  status: "open" | "closed";
  note?: string;
}

interface OwnerCashShiftRow {
  id: string;
  store_id: string;
  branch_id?: string | null;
  branch_name?: string | null;
  opened_at: string;
  opening_float: number | string;
  expected_cash?: number | string | null;
  status: string;
  note?: string | null;
}

function mapOwnerCashShift(row: OwnerCashShiftRow): OwnerCashShift {
  return {
    id: row.id,
    storeId: row.store_id,
    branchId: row.branch_id ?? undefined,
    branchName: row.branch_name ?? undefined,
    openedAt: row.opened_at,
    openingFloat: Number(row.opening_float ?? 0),
    expectedCash: numberOrUndefined(row.expected_cash),
    status: row.status === "closed" ? "closed" : "open",
    note: row.note ?? undefined
  };
}

function ownerShiftUnavailable(message: string): boolean {
  return (
    message.includes("owner_cash_shift") ||
    message.toLowerCase().includes("could not find the function") ||
    message.toLowerCase().includes("schema cache")
  );
}

export async function getActiveOwnerCashShift(storeId: string, branchId?: string) {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId)) {
    return { skippedReason: "Owner shifts are available after this shop is connected to Supabase." };
  }
  const { data, error } = await supabase.rpc("get_active_owner_cash_shift", {
    target_store_id: storeId,
    target_branch_id: branchId && isSupabaseUuid(branchId) ? branchId : null
  });
  if (error) {
    return ownerShiftUnavailable(error.message)
      ? { unavailable: true as const, error: error.message }
      : { error: error.message };
  }
  const row = Array.isArray(data) ? data[0] : data;
  return { shift: row ? mapOwnerCashShift(row as OwnerCashShiftRow) : undefined };
}

export async function openOwnerCashShift(
  storeId: string,
  branchId: string | undefined,
  openingFloat: number,
  note?: string
) {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId)) {
    return { skippedReason: "Owner shifts are available after this shop is connected to Supabase." };
  }
  const { data, error } = await supabase.rpc("open_owner_cash_shift", {
    target_store_id: storeId,
    target_branch_id: branchId && isSupabaseUuid(branchId) ? branchId : null,
    opening_float_value: openingFloat,
    note_value: note?.trim() || null
  });
  if (error) {
    return ownerShiftUnavailable(error.message)
      ? { unavailable: true as const, error: error.message }
      : { error: error.message };
  }
  const row = Array.isArray(data) ? data[0] : data;
  return { shift: row ? mapOwnerCashShift(row as OwnerCashShiftRow) : undefined };
}

export async function closeOwnerCashShift(
  storeId: string,
  shiftId: string,
  countedCash: number,
  note?: string
) {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId) || !isSupabaseUuid(shiftId)) {
    return { skippedReason: "Owner shifts are available after this shop is connected to Supabase." };
  }
  const { data, error } = await supabase.rpc("close_owner_cash_shift", {
    target_store_id: storeId,
    target_shift_id: shiftId,
    counted_cash_value: countedCash,
    note_value: note?.trim() || null
  });
  if (error) {
    return ownerShiftUnavailable(error.message)
      ? { unavailable: true as const, error: error.message }
      : { error: error.message };
  }
  const row = (Array.isArray(data) ? data[0] : data) as
    | {
        id: string;
        expected_cash: number | string;
        counted_cash: number | string;
        variance: number | string;
        closed_at: string;
      }
    | null
    | undefined;
  return {
    result: row
      ? {
          id: row.id,
          expectedCash: Number(row.expected_cash),
          countedCash: Number(row.counted_cash),
          variance: Number(row.variance),
          closedAt: row.closed_at
        }
      : undefined
  };
}
