import { isSupabaseUuid } from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";

export interface StoreCheckoutSettings {
  taxRate: number;
}

interface StoreCheckoutSettingsRow {
  tax_rate: number | string;
}

function normalizeTaxRate(value: number) {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.min(1, Math.max(0, Math.round(value * 10000) / 10000));
}

function mapStoreCheckoutSettings(row: StoreCheckoutSettingsRow): StoreCheckoutSettings {
  return { taxRate: normalizeTaxRate(Number(row.tax_rate ?? 0)) };
}

export async function getStoreCheckoutSettings(storeId: string, terminalToken?: string) {
  if (!isSupabaseConfigured || !supabase) {
    return { settings: { taxRate: 0 } satisfies StoreCheckoutSettings };
  }
  if (!isSupabaseUuid(storeId)) {
    return { error: "This shop does not have a valid Supabase store id." };
  }

  const { data, error } = await supabase.rpc("get_store_checkout_settings", {
    target_store_id: storeId,
    terminal_token: terminalToken?.trim() || null
  });
  if (error) {
    return { error: error.message };
  }

  const row = Array.isArray(data) ? data[0] : data;
  return {
    settings: row ? mapStoreCheckoutSettings(row as StoreCheckoutSettingsRow) : { taxRate: 0 }
  };
}

export async function updateStoreCheckoutSettings(storeId: string, taxRate: number) {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Connect this shop to Supabase to save checkout settings." };
  }
  if (!isSupabaseUuid(storeId)) {
    return { error: "This shop does not have a valid Supabase store id." };
  }

  const normalizedTaxRate = normalizeTaxRate(taxRate);
  const { data, error } = await supabase.rpc("update_store_checkout_settings", {
    target_store_id: storeId,
    tax_rate_value: normalizedTaxRate
  });
  if (error) {
    return { error: error.message };
  }

  const row = Array.isArray(data) ? data[0] : data;
  return {
    settings: row ? mapStoreCheckoutSettings(row as StoreCheckoutSettingsRow) : { taxRate: normalizedTaxRate }
  };
}
