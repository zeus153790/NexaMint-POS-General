import { isSupabaseUuid } from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";
import type { CashierProfile, CashierRole, CashierTerminalDevice } from "../types/pos";

interface CashierProfileRow {
  id: string;
  store_id: string;
  name: string;
  role: CashierRole;
  is_active: boolean;
  branch_ids: string[] | null;
  branch_names: string[] | null;
  last_used_at: string | null;
  created_at: string;
}

interface CashierTerminalDeviceRow {
  id: string;
  store_id: string;
  label: string;
  branch_id: string | null;
  branch_name: string | null;
  is_active: boolean;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface SaveCashierProfileInput {
  id?: string;
  name: string;
  role: CashierRole;
  pin?: string;
  isActive: boolean;
  branchIds: string[];
}

function mapCashierProfile(row: CashierProfileRow): CashierProfile {
  return {
    id: row.id,
    storeId: row.store_id,
    name: row.name,
    role: row.role,
    isActive: row.is_active,
    branchIds: Array.isArray(row.branch_ids) ? row.branch_ids.filter((id) => typeof id === "string") : [],
    branchNames: Array.isArray(row.branch_names) ? row.branch_names.filter((name) => typeof name === "string") : [],
    lastUsedAt: row.last_used_at ?? undefined,
    createdAt: row.created_at
  };
}

function mapCashierTerminalDevice(row: CashierTerminalDeviceRow): CashierTerminalDevice {
  return {
    id: row.id,
    storeId: row.store_id,
    label: row.label,
    branchId: row.branch_id ?? undefined,
    branchName: row.branch_name ?? undefined,
    isActive: row.is_active,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? undefined,
    revokedAt: row.revoked_at ?? undefined
  };
}

export async function listCashierProfiles(storeId: string) {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Connect this shop to Supabase to manage cashier PIN profiles." };
  }
  if (!isSupabaseUuid(storeId)) {
    return { error: "This shop does not have a valid Supabase store id." };
  }

  const { data, error } = await supabase.rpc("list_cashier_profiles", { target_store_id: storeId });
  if (error) {
    return { error: error.message };
  }
  return { profiles: ((data ?? []) as CashierProfileRow[]).map(mapCashierProfile) };
}

export async function saveCashierProfile(storeId: string, input: SaveCashierProfileInput) {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Connect this shop to Supabase to manage cashier PIN profiles." };
  }
  if (!isSupabaseUuid(storeId)) {
    return { error: "This shop does not have a valid Supabase store id." };
  }

  const { data, error } = await supabase.rpc("save_cashier_profile", {
    target_store_id: storeId,
    profile_id: input.id && isSupabaseUuid(input.id) ? input.id : null,
    profile_name: input.name.trim(),
    profile_role: input.role,
    profile_pin: input.pin?.trim() || null,
    profile_is_active: input.isActive,
    profile_branch_ids: input.branchIds.filter(isSupabaseUuid)
  });
  if (error) {
    return { error: error.message };
  }

  const row = Array.isArray(data) ? data[0] : data;
  return { profile: row ? mapCashierProfile(row as CashierProfileRow) : undefined };
}

export async function listCashierTerminalDevices(storeId: string) {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Connect this shop to Supabase to manage cashier terminals." };
  }
  if (!isSupabaseUuid(storeId)) {
    return { error: "This shop does not have a valid Supabase store id." };
  }

  const { data, error } = await supabase.rpc("list_cashier_terminal_devices", { target_store_id: storeId });
  if (error) {
    return { error: error.message };
  }
  return { devices: ((data ?? []) as CashierTerminalDeviceRow[]).map(mapCashierTerminalDevice) };
}

export async function revokeCashierTerminalDevice(storeId: string, deviceId: string) {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Connect this shop to Supabase to manage cashier terminals." };
  }
  if (!isSupabaseUuid(storeId) || !isSupabaseUuid(deviceId)) {
    return { error: "This terminal does not have a valid Supabase device id." };
  }

  const { data, error } = await supabase.rpc("revoke_cashier_terminal_device", {
    target_store_id: storeId,
    target_device_id: deviceId
  });
  if (error) {
    return { error: error.message };
  }

  const row = Array.isArray(data) ? data[0] : data;
  return { device: row ? mapCashierTerminalDevice(row as CashierTerminalDeviceRow) : undefined };
}
