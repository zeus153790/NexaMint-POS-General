import { isSupabaseUuid } from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";
import type { Customer, CustomerPurchase, TerminalCustomer } from "../types/pos";

interface CustomerRow {
  id: string;
  store_id: string;
  name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  note: string | null;
  is_active: boolean;
  credit_enabled?: boolean | null;
  credit_limit?: number | string | null;
  credit_balance?: number | string | null;
  price_tier?: string | null;
  transaction_count: number | string | null;
  total_spent: number | string | null;
  last_purchase_at: string | null;
  created_at: string;
  updated_at: string;
}

interface CustomerPurchaseRow {
  id: string;
  transaction_number: string;
  branch_name: string | null;
  total: number | string;
  status: string;
  transaction_type: string;
  payment_method: string | null;
  created_at: string;
}

interface TerminalCustomerRow {
  id: string;
  name: string;
  phone: string | null;
  credit_enabled?: boolean | null;
  credit_limit?: number | string | null;
  credit_balance?: number | string | null;
  price_tier?: string | null;
}

export interface SaveCustomerInput {
  id?: string;
  name: string;
  phone?: string;
  email?: string;
  address?: string;
  note?: string;
  isActive?: boolean;
}

function unavailable(storeId: string) {
  return !isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId);
}

function mapCustomer(row: CustomerRow): Customer {
  return {
    id: row.id,
    storeId: row.store_id,
    name: row.name,
    phone: row.phone ?? undefined,
    email: row.email ?? undefined,
    address: row.address ?? undefined,
    note: row.note ?? undefined,
    isActive: Boolean(row.is_active),
    creditEnabled: row.credit_enabled === undefined || row.credit_enabled === null ? undefined : Boolean(row.credit_enabled),
    creditLimit: row.credit_limit === undefined || row.credit_limit === null ? undefined : Number(row.credit_limit),
    creditBalance: row.credit_balance === undefined || row.credit_balance === null ? undefined : Number(row.credit_balance),
    priceTier: row.price_tier === "wholesale" ? "wholesale" : row.price_tier === "retail" ? "retail" : undefined,
    transactionCount: Number(row.transaction_count ?? 0),
    totalSpent: Number(row.total_spent ?? 0),
    lastPurchaseAt: row.last_purchase_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapCustomerPurchase(row: CustomerPurchaseRow): CustomerPurchase {
  return {
    id: row.id,
    transactionNumber: row.transaction_number,
    branchName: row.branch_name ?? undefined,
    total: Number(row.total ?? 0),
    status: row.status,
    transactionType: row.transaction_type === "return" ? "return" : "sale",
    paymentMethod: row.payment_method ?? undefined,
    createdAt: row.created_at
  };
}

export async function listStoreCustomers(
  storeId: string,
  options: { search?: string; includeInactive?: boolean } = {}
) {
  if (unavailable(storeId)) {
    return { skippedReason: "Connect this shop to Supabase to manage customers." };
  }

  const { data, error } = await supabase!.rpc("list_store_customers", {
    target_store_id: storeId,
    search_query: options.search?.trim() || null,
    include_inactive: options.includeInactive ?? false
  });
  if (error) {
    return { error: error.message };
  }

  return { customers: ((data ?? []) as CustomerRow[]).map(mapCustomer) };
}

export async function saveStoreCustomer(storeId: string, input: SaveCustomerInput) {
  if (unavailable(storeId)) {
    return { skippedReason: "Connect this shop to Supabase to manage customers." };
  }

  const { data, error } = await supabase!.rpc("save_store_customer", {
    target_store_id: storeId,
    target_customer_id: input.id && isSupabaseUuid(input.id) ? input.id : null,
    customer_name: input.name.trim(),
    customer_phone: input.phone?.trim() || null,
    customer_email: input.email?.trim() || null,
    customer_address: input.address?.trim() || null,
    customer_note: input.note?.trim() || null,
    customer_is_active: input.isActive ?? true
  });

  return error ? { error: error.message } : { customerId: data as string | undefined };
}

export async function retireStoreCustomer(storeId: string, customerId: string) {
  if (unavailable(storeId) || !isSupabaseUuid(customerId)) {
    return { skippedReason: "Connect this shop to Supabase before retiring a customer." };
  }

  const { error } = await supabase!.rpc("retire_store_customer", {
    target_store_id: storeId,
    target_customer_id: customerId
  });
  return error ? { error: error.message } : {};
}

export async function listStoreCustomerPurchases(storeId: string, customerId: string, rowLimit = 50) {
  if (unavailable(storeId) || !isSupabaseUuid(customerId)) {
    return { skippedReason: "Connect this shop to Supabase to view customer receipt history." };
  }

  const { data, error } = await supabase!.rpc("list_store_customer_purchases", {
    target_store_id: storeId,
    target_customer_id: customerId,
    row_limit: Math.max(1, Math.min(rowLimit, 100))
  });
  if (error) {
    return { error: error.message };
  }

  return { purchases: ((data ?? []) as CustomerPurchaseRow[]).map(mapCustomerPurchase) };
}

export async function listTerminalCustomers(storeId: string, terminalToken: string, search?: string) {
  if (unavailable(storeId) || !terminalToken.trim()) {
    return { skippedReason: "A registered cashier terminal is required to look up customers." };
  }

  const { data, error } = await supabase!.rpc("list_terminal_customers", {
    target_store_id: storeId,
    terminal_token: terminalToken,
    search_query: search?.trim() || null
  });
  if (error) {
    return { error: error.message };
  }

  return {
    customers: ((data ?? []) as TerminalCustomerRow[]).map(
      (row): TerminalCustomer => ({
        id: row.id,
        name: row.name,
        phone: row.phone ?? undefined,
        creditEnabled: row.credit_enabled === undefined || row.credit_enabled === null ? undefined : Boolean(row.credit_enabled),
        creditLimit: row.credit_limit === undefined || row.credit_limit === null ? undefined : Number(row.credit_limit),
        creditBalance: row.credit_balance === undefined || row.credit_balance === null ? undefined : Number(row.credit_balance),
        priceTier: row.price_tier === "wholesale" ? "wholesale" : row.price_tier === "retail" ? "retail" : undefined
      })
    )
  };
}
