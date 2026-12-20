import { isSupabaseUuid } from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";

/**
 * Owner Activity reads (Batch S2): POS audit log, returns list, and client
 * error reports. All three RPCs arrive with migration
 * 20261220000001_trust_visibility_audit_observability.sql, so every call
 * feature-detects a missing function and reports `unavailable` instead of
 * an error — the panel then shows "apply the update" copy while the rest
 * of the POS keeps working on the pre-migration database.
 */

export type ActivityFilter = "all" | "price" | "staff" | "terminal" | "returns" | "errors";

export interface PosAuditEntry {
  id: string;
  branchId?: string;
  actorUserId?: string;
  action: string;
  entityType: string;
  entityId: string;
  entityLabel?: string;
  beforeData?: Record<string, unknown> | null;
  afterData?: Record<string, unknown> | null;
  createdAt: string;
}

export interface PosReturnEntry {
  id: string;
  originalReceiptNumber: string;
  returnReceiptNumber: string;
  memberName?: string;
  reason: string;
  refundMethod: string;
  refundTotal: number;
  itemCount: number;
  returnedQuantity: number;
  createdAt: string;
}

export interface ClientErrorEntry {
  id: string;
  source: string;
  message: string;
  pagePath?: string;
  occurrenceCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

interface RpcFailure {
  code?: string;
  message?: string;
}

/** True when the RPC does not exist yet (S2 migration not applied). */
export function isMissingRpcError(error: RpcFailure | null | undefined): boolean {
  if (!error) return false;
  const message = (error.message ?? "").toLowerCase();
  return (
    error.code === "PGRST202" ||
    error.code === "42883" ||
    message.includes("could not find the function") ||
    message.includes("does not exist")
  );
}

export interface ActivityResult<T> {
  entries?: T[];
  unavailable?: boolean;
  error?: string;
  skippedReason?: string;
}

function guard(storeId: string): ActivityResult<never> | null {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Connect this shop to Supabase to view activity." };
  }
  if (!isSupabaseUuid(storeId)) {
    return { error: "This shop does not have a valid Supabase store id." };
  }
  return null;
}

export async function listPosAuditLog(
  storeId: string,
  filter: ActivityFilter,
  limit = 100
): Promise<ActivityResult<PosAuditEntry>> {
  const blocked = guard(storeId);
  if (blocked || !supabase) return blocked ?? { skippedReason: "Supabase is not configured." };

  const { data, error } = await supabase.rpc("list_pos_audit_log", {
    target_store_id: storeId,
    action_filter: filter === "all" ? null : filter,
    result_limit: limit
  });
  if (error) {
    return isMissingRpcError(error) ? { unavailable: true } : { error: error.message };
  }
  const entries: PosAuditEntry[] = ((data ?? []) as Record<string, unknown>[]).map((row) => ({
    id: String(row.id),
    branchId: (row.branch_id as string | null) ?? undefined,
    actorUserId: (row.actor_user_id as string | null) ?? undefined,
    action: String(row.action),
    entityType: String(row.entity_type),
    entityId: String(row.entity_id),
    entityLabel: (row.entity_label as string | null) ?? undefined,
    beforeData: (row.before_data as Record<string, unknown> | null) ?? null,
    afterData: (row.after_data as Record<string, unknown> | null) ?? null,
    createdAt: String(row.created_at)
  }));
  return { entries };
}

export async function listPosReturns(
  storeId: string,
  limit = 100
): Promise<ActivityResult<PosReturnEntry>> {
  const blocked = guard(storeId);
  if (blocked || !supabase) return blocked ?? { skippedReason: "Supabase is not configured." };

  const { data, error } = await supabase.rpc("list_pos_returns", {
    target_store_id: storeId,
    result_limit: limit
  });
  if (error) {
    return isMissingRpcError(error) ? { unavailable: true } : { error: error.message };
  }
  const entries: PosReturnEntry[] = ((data ?? []) as Record<string, unknown>[]).map((row) => ({
    id: String(row.id),
    originalReceiptNumber: String(row.original_receipt_number ?? ""),
    returnReceiptNumber: String(row.return_receipt_number ?? ""),
    memberName: (row.member_name as string | null) ?? undefined,
    reason: String(row.reason ?? ""),
    refundMethod: String(row.refund_method ?? ""),
    refundTotal: Number(row.refund_total ?? 0),
    itemCount: Number(row.item_count ?? 0),
    returnedQuantity: Number(row.returned_quantity ?? 0),
    createdAt: String(row.created_at)
  }));
  return { entries };
}

export async function listClientErrorReports(
  storeId: string,
  limit = 100
): Promise<ActivityResult<ClientErrorEntry>> {
  const blocked = guard(storeId);
  if (blocked || !supabase) return blocked ?? { skippedReason: "Supabase is not configured." };

  const { data, error } = await supabase.rpc("list_client_error_reports", {
    target_store_id: storeId,
    result_limit: limit
  });
  if (error) {
    return isMissingRpcError(error) ? { unavailable: true } : { error: error.message };
  }
  const entries: ClientErrorEntry[] = ((data ?? []) as Record<string, unknown>[]).map((row) => ({
    id: String(row.id),
    source: String(row.source ?? ""),
    message: String(row.message ?? ""),
    pagePath: (row.page_path as string | null) ?? undefined,
    occurrenceCount: Number(row.occurrence_count ?? 1),
    firstSeenAt: String(row.first_seen_at),
    lastSeenAt: String(row.last_seen_at)
  }));
  return { entries };
}
