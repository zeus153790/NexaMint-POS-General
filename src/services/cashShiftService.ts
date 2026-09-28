import { isSupabaseUuid } from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";
import type { CashShift } from "../types/pos";

interface CashShiftRow {
  id: string;
  store_id: string;
  branch_id?: string | null;
  branch_name?: string | null;
  member_id: string;
  cashier_name: string;
  opened_at: string;
  opening_float: number | string;
  expected_cash: number | string | null;
  counted_cash?: number | string | null;
  variance?: number | string | null;
  note: string | null;
  closed_at?: string | null;
}

function numberOrUndefined(value: number | string | null | undefined) {
  return value === null || value === undefined ? undefined : Number(value);
}

function mapCashShift(row: CashShiftRow): CashShift {
  return {
    id: row.id,
    storeId: row.store_id,
    branchId: row.branch_id ?? undefined,
    branchName: row.branch_name ?? undefined,
    cashierMemberId: row.member_id,
    cashierName: row.cashier_name,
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
