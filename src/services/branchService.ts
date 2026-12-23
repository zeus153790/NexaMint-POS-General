import type { Branch } from "../types/pos";
import { isSupabaseUuid } from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";

interface BranchRow {
  id: string;
  store_id: string;
  name: string;
  code: string | null;
  address: string | null;
  phone: string | null;
  is_active: boolean;
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

export interface SaveBranchInput {
  id?: string;
  name: string;
  code?: string;
  address?: string;
  phone?: string;
  isActive?: boolean;
}

export interface TransferBranchInventoryInput {
  sourceBranchId: string;
  destinationBranchId: string;
  productId: string;
  variantId?: string;
  quantity: number;
  reason?: string;
}

function mapBranch(row: BranchRow): Branch {
  return {
    id: row.id,
    storeId: row.store_id,
    name: row.name,
    code: row.code ?? undefined,
    address: row.address ?? undefined,
    phone: row.phone ?? undefined,
    isActive: row.is_active,
    isDefault: row.is_default,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function unavailable(storeId: string) {
  return !isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId);
}

export async function listStoreBranches(storeId: string) {
  if (unavailable(storeId)) {
    return { skippedReason: "Connect this shop to Supabase to manage branches." };
  }

  const { data, error } = await supabase!.rpc("list_store_branches", { target_store_id: storeId });
  if (error) {
    return { error: error.message };
  }

  return { branches: ((data ?? []) as BranchRow[]).map(mapBranch) };
}

export async function saveStoreBranch(storeId: string, input: SaveBranchInput) {
  if (unavailable(storeId)) {
    return { skippedReason: "Connect this shop to Supabase to manage branches." };
  }

  const { data, error } = await supabase!.rpc("save_store_branch", {
    target_store_id: storeId,
    target_branch_id: input.id && isSupabaseUuid(input.id) ? input.id : null,
    branch_name: input.name.trim(),
    branch_code: input.code?.trim() || null,
    branch_address: input.address?.trim() || null,
    branch_phone: input.phone?.trim() || null,
    branch_is_active: input.isActive ?? true
  });
  if (error) {
    return { error: error.message };
  }

  const row = Array.isArray(data) ? data[0] : data;
  return { branch: row ? mapBranch(row as BranchRow) : undefined };
}

export async function transferBranchInventory(storeId: string, input: TransferBranchInventoryInput) {
  if (unavailable(storeId)) {
    return { skippedReason: "Connect this shop to Supabase to transfer branch stock." };
  }

  if (
    !isSupabaseUuid(input.sourceBranchId) ||
    !isSupabaseUuid(input.destinationBranchId) ||
    !isSupabaseUuid(input.productId)
  ) {
    return { error: "Choose a valid product and two branches before transferring stock." };
  }

  const { data, error } = await supabase!.rpc("transfer_branch_inventory", {
    target_store_id: storeId,
    source_branch_id: input.sourceBranchId,
    destination_branch_id: input.destinationBranchId,
    target_product_id: input.productId,
    transfer_quantity: input.quantity,
    transfer_reason: input.reason?.trim() || null,
    // Only sent for variant transfers so pre-Batch-B servers (old
    // signature) keep accepting plain product transfers.
    ...(input.variantId && isSupabaseUuid(input.variantId)
      ? { target_variant_id: input.variantId }
      : {})
  });
  if (error) {
    return { error: error.message };
  }

  return { result: Array.isArray(data) ? data[0] : data };
}
