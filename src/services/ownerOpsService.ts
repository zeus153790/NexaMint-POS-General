const isSupabaseUuid = (value: string | undefined): value is string =>
  Boolean(value?.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i));
import { isSupabaseConfigured, supabase } from "./supabase";

/**
 * U3 owner daily-ops RPCs. Every call is tolerant pre-migration: a missing
 * function returns { unavailable: true } so the UI can fall back (per-line
 * receiving without expiry, per-product price edits) or explain clearly
 * (expiry capture and lot write-off must never silently lose data).
 */

export interface ReceiveLineInput {
  movementId: string;
  productId: string;
  variantId?: string;
  quantity: number;
  unitCost: number;
  expiryDate?: string;
  batchNumber?: string;
}

function isMissingFunction(message: string, fn: string) {
  return message.includes(fn) || message.includes("Could not find the function") || message.includes("PGRST202");
}

export async function receiveStockBatch(input: {
  storeId: string;
  branchId?: string;
  supplierId?: string;
  reference?: string;
  note?: string;
  lines: ReceiveLineInput[];
}): Promise<{ error?: string; unavailable?: boolean; received?: number }> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(input.storeId)) {
    return { unavailable: true };
  }
  const { data, error } = await supabase.rpc("receive_stock_batch", {
    target_store_id: input.storeId,
    target_branch_id: isSupabaseUuid(input.branchId) ? input.branchId : null,
    target_supplier_id: isSupabaseUuid(input.supplierId) ? input.supplierId : null,
    receipt_reference: input.reference?.trim() || null,
    receipt_note: input.note?.trim() || null,
    lines: input.lines.map((line) => ({
      movementId: line.movementId,
      productId: line.productId,
      variantId: line.variantId || null,
      quantity: line.quantity,
      unitCost: line.unitCost,
      expiryDate: line.expiryDate || null,
      batchNumber: line.batchNumber?.trim() || null
    }))
  });
  if (error) {
    return isMissingFunction(error.message, "receive_stock_batch")
      ? { unavailable: true }
      : { error: error.message };
  }
  return { received: typeof data === "number" ? data : input.lines.length };
}

export async function writeOffStockLot(input: {
  storeId: string;
  lotId: string;
  quantity: number;
  reason: string;
  movementId: string;
}): Promise<{ error?: string; unavailable?: boolean }> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(input.storeId) || !isSupabaseUuid(input.lotId)) {
    return { unavailable: true };
  }
  const { error } = await supabase.rpc("write_off_stock_lot", {
    target_store_id: input.storeId,
    target_lot_id: input.lotId,
    write_off_quantity: input.quantity,
    write_off_reason: input.reason,
    movement_id: input.movementId
  });
  if (error) {
    return isMissingFunction(error.message, "write_off_stock_lot")
      ? { unavailable: true }
      : { error: error.message };
  }
  return {};
}

export async function updateExpirySettings(input: {
  storeId: string;
  alertDays: number;
  policy: "block" | "manager_override";
}): Promise<{ error?: string; unavailable?: boolean }> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(input.storeId)) {
    return { unavailable: true };
  }
  const { error } = await supabase.rpc("update_store_expiry_settings", {
    target_store_id: input.storeId,
    expiry_alert_days: input.alertDays,
    expired_sale_policy: input.policy
  });
  if (error) {
    return isMissingFunction(error.message, "update_store_expiry_settings")
      ? { unavailable: true }
      : { error: error.message };
  }
  return {};
}

export interface PriceUpdateInput {
  productId: string;
  price: number;
  cost?: number;
}

/** Atomic bulk price/cost update. Stock is never touched by this RPC. */
export async function bulkUpdateProductPrices(
  storeId: string,
  updates: PriceUpdateInput[]
): Promise<{ error?: string; unavailable?: boolean; updated?: number }> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId)) {
    return { unavailable: true };
  }
  const { data, error } = await supabase.rpc("bulk_update_product_prices", {
    target_store_id: storeId,
    updates: updates.map((update) => ({
      productId: update.productId,
      price: update.price,
      cost: update.cost ?? null
    }))
  });
  if (error) {
    return isMissingFunction(error.message, "bulk_update_product_prices")
      ? { unavailable: true }
      : { error: error.message };
  }
  return { updated: typeof data === "number" ? data : updates.length };
}

export interface ReportSplitRow {
  key: string;
  amount: number;
  count: number;
}

export interface ReportSplits {
  paymentMethods: ReportSplitRow[];
  cashiers: ReportSplitRow[];
}

function mapSplitRows(raw: unknown): ReportSplitRow[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    return [{
      key: typeof row.key === "string" ? row.key : "",
      amount: Number(row.amount ?? 0),
      count: Number(row.count ?? 0)
    }];
  }).filter((row) => row.key);
}

export async function getReportSplits(input: {
  storeId: string;
  startDate: string;
  endDate: string;
  branchId?: string;
}): Promise<{ data?: ReportSplits; error?: string; unavailable?: boolean }> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(input.storeId)) {
    return { unavailable: true };
  }
  const { data, error } = await supabase.rpc("get_report_splits", {
    target_store_id: input.storeId,
    start_date: input.startDate,
    end_date: input.endDate,
    target_branch_id: isSupabaseUuid(input.branchId) ? input.branchId : null
  });
  if (error) {
    return isMissingFunction(error.message, "get_report_splits")
      ? { unavailable: true }
      : { error: error.message };
  }
  const payload = (data ?? {}) as Record<string, unknown>;
  return {
    data: {
      paymentMethods: mapSplitRows(payload.paymentMethods),
      cashiers: mapSplitRows(payload.cashiers)
    }
  };
}

export interface ReportTotals {
  revenue: number;
  costOfGoodsSold: number;
  grossProfit: number;
  transactionCount: number;
  lineCount: number;
  quantitySold: number;
}

/**
 * Server report totals (Batch B F8): same revenue/COGS formulas as
 * Finances P&L, uncapped. Pre-migration returns unavailable and Reports
 * falls back to the capped client ledger with an explicit warning.
 */
export async function getReportTotals(input: {
  storeId: string;
  startDate: string;
  endDate: string;
  branchId?: string;
}): Promise<{ data?: ReportTotals; error?: string; unavailable?: boolean }> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(input.storeId)) {
    return { unavailable: true };
  }
  const { data, error } = await supabase.rpc("get_report_totals", {
    target_store_id: input.storeId,
    start_date: input.startDate,
    end_date: input.endDate,
    target_branch_id: isSupabaseUuid(input.branchId) ? input.branchId : null
  });
  if (error) {
    return isMissingFunction(error.message, "get_report_totals")
      ? { unavailable: true }
      : { error: error.message };
  }
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | undefined;
  if (!row) return { unavailable: true };
  return {
    data: {
      revenue: Number(row.revenue ?? 0),
      costOfGoodsSold: Number(row.cost_of_goods_sold ?? 0),
      grossProfit: Number(row.gross_profit ?? 0),
      transactionCount: Number(row.transaction_count ?? 0),
      lineCount: Number(row.line_count ?? 0),
      quantitySold: Number(row.quantity_sold ?? 0)
    }
  };
}

export interface StockDriftRow {
  productId: string;
  productName: string;
  variantId?: string;
  variantLabel?: string;
  branchId?: string;
  branchName?: string;
  issue: string;
  expected: number;
  actual: number;
}

/** Stock derivation drift preview (Batch B F7); read-only. */
export async function getStockReconciliation(
  storeId: string
): Promise<{ rows?: StockDriftRow[]; error?: string; unavailable?: boolean }> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId)) {
    return { unavailable: true };
  }
  const { data, error } = await supabase.rpc("get_stock_reconciliation", {
    target_store_id: storeId
  });
  if (error) {
    return isMissingFunction(error.message, "get_stock_reconciliation")
      ? { unavailable: true }
      : { error: error.message };
  }
  const rows = (Array.isArray(data) ? data : []).flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    return [{
      productId: String(row.product_id ?? ""),
      productName: String(row.product_name ?? ""),
      variantId: typeof row.variant_id === "string" ? row.variant_id : undefined,
      variantLabel: typeof row.variant_label === "string" ? row.variant_label : undefined,
      branchId: typeof row.branch_id === "string" ? row.branch_id : undefined,
      branchName: typeof row.branch_name === "string" ? row.branch_name : undefined,
      issue: String(row.issue ?? ""),
      expected: Number(row.expected ?? 0),
      actual: Number(row.actual ?? 0)
    }];
  });
  return { rows };
}

/** Owner-invoked derivation repair (Batch B F7); audit-logged server-side. */
export async function reconcileStockDerivation(
  storeId: string
): Promise<{ fixed?: number; error?: string; unavailable?: boolean }> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId)) {
    return { unavailable: true };
  }
  const { data, error } = await supabase.rpc("reconcile_stock_derivation", {
    target_store_id: storeId
  });
  if (error) {
    return isMissingFunction(error.message, "reconcile_stock_derivation")
      ? { unavailable: true }
      : { error: error.message };
  }
  return { fixed: typeof data === "number" ? data : 0 };
}
