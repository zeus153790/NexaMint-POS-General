import { isSupabaseConfigured, supabase } from "./supabase";
import { receiveStockBatch, writeOffStockLot } from "./ownerOpsService";
import type { Counter, InventoryMovement, Product, ProductVariant, SalesLedgerEntry, StockLot } from "../types/pos";
import { planOpeningStock } from "../utils/openingExpiry";

interface ProductRow {
  id: string;
  store_id: string;
  branch_id?: string | null;
  counter_id: string | null;
  name: string;
  name_mm: string | null;
  sku: string;
  barcode: string | null;
  qr_code: string | null;
  price: number | string;
  cost: number | string;
  stock: number | string;
  low_stock_threshold: number | string;
  tracking_modes: string[] | null;
  custom_fields: { color?: string; category?: string; unitLabel?: string; shelfCode?: string } | null;
  is_active?: boolean | null;
  /** U3 lot overlay; absent before the U3 migration. */
  lots?: unknown;
  variants?: unknown;
  wholesale_price?: number | string | null;
  pack_label?: string | null;
  pack_size?: number | string | null;
  pack_price?: number | string | null;
  pack_barcode?: string | null;
  expiry_alert_days?: number | string | null;
  expired_sale_policy?: string | null;
}

function mapLots(raw: unknown): StockLot[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const lots: StockLot[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const quantity = Number(row.quantity ?? 0);
    if (typeof row.id !== "string" || !Number.isFinite(quantity) || quantity <= 0) continue;
    lots.push({
      id: row.id,
      batchNumber: typeof row.batchNumber === "string" ? row.batchNumber : undefined,
      expiryDate: typeof row.expiryDate === "string" ? row.expiryDate.slice(0, 10) : undefined,
      quantity,
      branchId: typeof row.branchId === "string" ? row.branchId : undefined,
      unitCost: row.unitCost === null || row.unitCost === undefined ? undefined : Number(row.unitCost),
      supplierName: typeof row.supplierName === "string" ? row.supplierName : undefined,
      receivedAt: typeof row.receivedAt === "string" ? row.receivedAt : undefined
    });
  }
  return lots.length ? lots : undefined;
}

function mapVariants(raw: unknown): ProductVariant[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const variants: ProductVariant[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== "string" || typeof row.label !== "string") continue;
    variants.push({
      id: row.id,
      label: row.label,
      sku: typeof row.sku === "string" ? row.sku : "",
      barcode: typeof row.barcode === "string" ? row.barcode : undefined,
      priceDelta: Number(row.priceDelta ?? 0),
      price: row.price === null || row.price === undefined ? undefined : Number(row.price),
      wholesalePrice:
        row.wholesalePrice === null || row.wholesalePrice === undefined ? undefined : Number(row.wholesalePrice),
      stock: Number(row.stock ?? 0),
      isActive: row.isActive === undefined ? true : Boolean(row.isActive)
    });
  }
  return variants.length ? variants : undefined;
}

interface InventoryMovementRow {
  id: string;
  store_id: string;
  branch_id?: string | null;
  product_id: string;
  variant_id: string | null;
  // PostgreSQL calls a received supplier delivery a "purchase". The app calls
  // the same operation "receive" so cashier-facing history remains clear.
  movement_type: string;
  quantity_change: number | string;
  quantity_after: number | string;
  unit_cost: number | string | null;
  supplier_id?: string | null;
  reference: string | null;
  reason: string | null;
  created_at: string;
  products:
    | { name: string; sku: string; counter_id: string | null; cost: number | string }
    | Array<{ name: string; sku: string; counter_id: string | null; cost: number | string }>
    | null;
}

interface TransactionRelation {
  id: string;
  local_id: string | null;
  created_at: string;
  status: string;
  branch_id?: string | null;
}

interface TransactionItemRow {
  id: string;
  transaction_id: string;
  store_id: string;
  product_id: string | null;
  product_name: string;
  sku: string | null;
  counter_id: string | null;
  quantity: number | string;
  line_total: number | string;
  line_cost: number | string;
  gross_profit: number | string;
  transactions: TransactionRelation | TransactionRelation[] | null;
}

export interface StoreActivity {
  inventoryMovements: InventoryMovement[];
  salesLedger: SalesLedgerEntry[];
  /** True when either history hit ACTIVITY_ROW_CAP; reports may be incomplete. */
  truncated?: boolean;
}

// PostgREST returns at most 1,000 rows per request by default, so activity
// history must be paged explicitly or owner reports silently truncate.
// The cap bounds payload/memory on slow connections; hitting it is surfaced
// to the owner (StoreActivity.truncated) instead of failing silently.
// Long term this should become a server-side aggregate RPC.
export const ACTIVITY_PAGE_SIZE = 1000;
// S4: was 20,000 rows per history per 45s poll (up to 40k rows). 5,000
// recent rows inside a 180-day window covers owner reports for a pilot
// shop; hitting the cap still surfaces StoreActivity.truncated. Long-term
// fix remains a server-side aggregate RPC.
export const ACTIVITY_ROW_CAP = 5000;
export const ACTIVITY_WINDOW_DAYS = 180;
export const CATALOG_PAGE_SIZE = 1000;
// Catalog must never silently truncate: page until a short page. The cap
// is only a runaway guard far above any pilot shop's SKU count.
export const CATALOG_ROW_CAP = 100000;

export interface PageResult<Row> {
  data: Row[] | null;
  error: { message: string } | null;
}

/**
 * Fetch rows page by page (range loop) until a short page or the cap.
 * `fetchPage(from, to)` must return the inclusive range, ordered stably.
 * When the cap is reached, one extra probe row distinguishes "exactly at
 * the cap" from "more history exists" (truncated).
 */
export async function fetchAllPages<Row>(
  fetchPage: (from: number, to: number) => PromiseLike<PageResult<Row>>,
  pageSize: number = ACTIVITY_PAGE_SIZE,
  cap: number = ACTIVITY_ROW_CAP
): Promise<{ rows: Row[]; truncated: boolean; error?: string }> {
  const rows: Row[] = [];
  while (rows.length < cap) {
    const from = rows.length;
    const to = Math.min(from + pageSize, cap) - 1;
    const result = await fetchPage(from, to);
    if (result.error) {
      return { rows, truncated: false, error: result.error.message };
    }
    const page = result.data ?? [];
    rows.push(...page);
    if (page.length < to - from + 1) {
      return { rows, truncated: false };
    }
  }
  const probe = await fetchPage(cap, cap);
  if (probe.error) {
    return { rows, truncated: false, error: probe.error.message };
  }
  return { rows, truncated: (probe.data ?? []).length > 0 };
}

/**
 * Cheap content fingerprint (FNV-1a over the mapped catalog) so polling
 * can skip replacing state — and re-rendering the grid — when nothing
 * changed. This does not save the fetch itself (no server ETag), it
 * saves the render churn and downstream recomputation.
 */
export function catalogFingerprint(products: Product[]): string {
  let hash = 0x811c9dc5;
  const mix = (text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
  };
  mix(String(products.length));
  for (const product of products) {
    mix(
      `${product.id}|${product.name}|${product.price}|${product.cost}|${product.stock}|${product.sku}|${product.barcode ?? ""}|${product.counterId}|${product.category}|${product.wholesalePrice ?? ""}|${product.packSize ?? ""}:${product.packPrice ?? ""}|${(product.variants ?? []).map((v) => `${v.id}:${v.stock}:${v.price ?? ""}`).join(",")}|${(product.lots ?? []).map((lot) => `${lot.id}:${lot.quantity}:${lot.expiryDate ?? ""}`).join(",")};`
    );
  }
  return `${products.length}:${(hash >>> 0).toString(16)}`;
}

const catalogFingerprints = new Map<string, string>();

export interface CatalogResult {
  products?: Product[];
  /** True when skipUnchanged was requested and content is identical. */
  unchanged?: boolean;
  error?: string;
}

function catalogResult(key: string, products: Product[], skipUnchanged: boolean): CatalogResult {
  const fingerprint = catalogFingerprint(products);
  const unchanged = skipUnchanged && catalogFingerprints.get(key) === fingerprint;
  catalogFingerprints.set(key, fingerprint);
  return unchanged ? { unchanged: true } : { products };
}

export function isSupabaseUuid(value: string | undefined): value is string {
  return Boolean(value?.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i));
}

function mapProduct(row: ProductRow): Product {
  return {
    id: row.id,
    tenantId: row.store_id,
    storeId: row.store_id,
    branchId: row.branch_id ?? undefined,
    name: row.name,
    nameMm: row.name_mm ?? undefined,
    sku: row.sku,
    barcode: row.barcode ?? undefined,
    qrCode: row.qr_code ?? undefined,
    counterId: row.counter_id ?? "general",
    category: row.custom_fields?.category ?? "General",
    price: Number(row.price ?? 0),
    cost: Number(row.cost ?? 0),
    stock: Number(row.stock ?? 0),
    lowStockThreshold: Number(row.low_stock_threshold ?? 0),
    trackingModes: (row.tracking_modes?.length ? row.tracking_modes : ["simple"]) as Product["trackingModes"],
    unitLabel: row.custom_fields?.unitLabel ?? "pcs",
    shelfCode: row.custom_fields?.shelfCode ?? undefined,
    color: row.custom_fields?.color ?? "#0f766e",
    isActive: row.is_active ?? true,
    lots: mapLots(row.lots),
    variants: mapVariants(row.variants),
    wholesalePrice:
      row.wholesale_price === null || row.wholesale_price === undefined ? undefined : Number(row.wholesale_price),
    packLabel: row.pack_label ?? undefined,
    packSize: row.pack_size === null || row.pack_size === undefined ? undefined : Number(row.pack_size),
    packPrice: row.pack_price === null || row.pack_price === undefined ? undefined : Number(row.pack_price),
    packBarcode: row.pack_barcode ?? undefined,
    expiryAlertDays: row.expiry_alert_days === null || row.expiry_alert_days === undefined
      ? undefined
      : Number(row.expiry_alert_days),
    expiredSalePolicy: row.expired_sale_policy === "manager_override" ? "manager_override" : "block"
  };
}

export async function listStoreProducts(
  storeId: string,
  branchId?: string,
  options: { skipUnchanged?: boolean } = {}
): Promise<CatalogResult> {
  if (!isSupabaseConfigured || !supabase) {
    return { products: [] };
  }
  const client = supabase;
  const key = `owner:${storeId}:${branchId ?? ""}`;

  if (branchId && isSupabaseUuid(branchId)) {
    // RPC results are also capped at 1,000 rows by PostgREST: page with
    // .range() or a >1,000-SKU shop silently loses products (S4 fix).
    const result = await fetchAllPages<ProductRow>(
      (from, to) =>
        client
          .rpc("get_owner_catalog", { target_store_id: storeId, target_branch_id: branchId })
          .range(from, to),
      CATALOG_PAGE_SIZE,
      CATALOG_ROW_CAP
    );
    if (result.error) return { error: result.error };
    return catalogResult(key, result.rows.map(mapProduct), Boolean(options.skipUnchanged));
  }

  const result = await fetchAllPages<ProductRow>(
    (from, to) =>
      client
        .from("products")
        .select(
          "id, store_id, counter_id, name, name_mm, sku, barcode, qr_code, price, cost, stock, low_stock_threshold, tracking_modes, custom_fields"
        )
        .eq("store_id", storeId)
        .eq("is_active", true)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to),
    CATALOG_PAGE_SIZE,
    CATALOG_ROW_CAP
  );
  if (result.error) return { error: result.error };
  return catalogResult(key, result.rows.map(mapProduct), Boolean(options.skipUnchanged));
}

export async function listTerminalStoreProducts(
  storeId: string,
  terminalToken: string,
  options: { skipUnchanged?: boolean } = {}
): Promise<CatalogResult> {
  if (!isSupabaseConfigured || !supabase) {
    return { products: [] };
  }

  if (!isSupabaseUuid(storeId) || !terminalToken) {
    return { error: "A valid cashier terminal session is required." };
  }

  const client = supabase;
  const result = await fetchAllPages<ProductRow>(
    (from, to) =>
      client
        .rpc("get_terminal_catalog", { target_store_id: storeId, terminal_token: terminalToken })
        .range(from, to),
    CATALOG_PAGE_SIZE,
    CATALOG_ROW_CAP
  );
  if (result.error) return { error: result.error };
  return catalogResult(`terminal:${storeId}`, result.rows.map(mapProduct), Boolean(options.skipUnchanged));
}

export async function saveProductToSupabase(product: Product): Promise<{ error?: string; skippedReason?: string }> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured." };
  }

  if (!product.storeId || !isSupabaseUuid(product.id)) {
    return { skippedReason: "Product has no Supabase store or UUID id yet." };
  }

  // With an opening expiry date the product is created at zero stock and
  // the opening quantity is received as a dated FEFO lot (see
  // utils/openingExpiry). The create RPC is idempotent by product id and
  // the lot receipt by movement id, so queue retries never double stock.
  // Pre-U3-migration the lot receipt is unavailable: return an error so
  // the operation stays queued instead of silently losing the date.
  const plan = planOpeningStock(product);
  const { error } = await supabase.rpc("create_product_with_opening_stock", {
    product_payload: productPayload(product, plan.createStock)
  });

  if (error) {
    return { error: error.message };
  }

  if (plan.receiveLine) {
    const received = await receiveStockBatch({
      storeId: product.storeId,
      branchId: product.branchId,
      reference: "Opening stock",
      lines: [plan.receiveLine]
    });
    if (received.unavailable) {
      return { error: "Opening-stock expiry needs the U3 database migration; it stays queued." };
    }
    if (received.error) {
      return { error: received.error };
    }
  }

  return syncProductTradeFields(product);
}

/**
 * Wholesale/pack fields (U4b) live behind their own RPC so the product
 * create/update payloads stay compatible with older servers. Pre-migration
 * the RPC is missing: report an error so the queued operation retries
 * after the migration instead of silently dropping the fields. Products
 * with no trade fields set skip the call entirely.
 */
export async function syncProductTradeFields(
  product: Product
): Promise<{ error?: string; skippedReason?: string }> {
  const hasTradeFields =
    product.wholesalePrice !== undefined || product.packSize !== undefined || product.packPrice !== undefined;
  if (!hasTradeFields) return {};
  if (!isSupabaseConfigured || !supabase || !product.storeId || !isSupabaseUuid(product.id)) {
    return { skippedReason: "Product has no Supabase store or UUID id yet." };
  }
  const { error } = await supabase.rpc("set_product_trade_fields", {
    target_store_id: product.storeId,
    target_product_id: product.id,
    wholesale_price_value: product.wholesalePrice ?? null,
    pack_label_value: product.packLabel ?? null,
    pack_size_value: product.packSize ?? null,
    pack_price_value: product.packPrice ?? null,
    pack_barcode_value: product.packBarcode ?? null
  });
  if (error) {
    return {
      error: error.message.includes("set_product_trade_fields")
        ? "Wholesale/pack fields need the U4b database migration; they stay queued."
        : error.message
    };
  }
  return {};
}

function productPayload(product: Product, stockOverride?: number) {
  return {
    id: product.id,
    storeId: product.storeId,
    branchId: product.branchId,
    counterId: isSupabaseUuid(product.counterId) ? product.counterId : null,
    name: product.name,
    nameMm: product.nameMm ?? null,
    sku: product.sku,
    barcode: product.barcode ?? null,
    qrCode: product.qrCode ?? null,
    price: product.price,
    cost: product.cost,
    stock: stockOverride ?? product.stock,
    lowStockThreshold: product.lowStockThreshold,
    trackingModes: product.trackingModes,
    color: product.color,
    category: product.category,
    unitLabel: product.unitLabel ?? "pcs",
    shelfCode: product.shelfCode ?? null
  };
}

export async function updateProductInSupabase(product: Product): Promise<{ error?: string; skippedReason?: string }> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured." };
  }

  if (!product.storeId || !isSupabaseUuid(product.id)) {
    return { skippedReason: "Product has no Supabase store or UUID id yet." };
  }

  const { error } = await supabase.rpc("update_product_catalog", {
    product_payload: productPayload(product)
  });

  if (error) return { error: error.message };
  return syncProductTradeFields(product);
}

export async function saveInventoryMovementToSupabase(
  movement: InventoryMovement
): Promise<{ error?: string; skippedReason?: string }> {
  // Lot write-off (U3): decrement the lot and branch stock atomically.
  // Pre-migration this errors and stays queued rather than losing the lot.
  if (movement.lotId && isSupabaseUuid(movement.lotId) && movement.quantityChange < 0 && movement.storeId) {
    const result = await writeOffStockLot({
      storeId: movement.storeId,
      lotId: movement.lotId,
      quantity: -movement.quantityChange,
      reason: movement.reason ?? "Expired",
      movementId: movement.id
    });
    if (result.unavailable) return { error: "Apply the U3 expiry migration, then sync this write-off again." };
    return result.error ? { error: result.error } : {};
  }
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured." };
  }

  if (!movement.storeId || !isSupabaseUuid(movement.productId)) {
    return { skippedReason: "Movement has no Supabase store or product UUID." };
  }

  const { error } = await supabase.rpc("record_inventory_movement", {
    movement_payload: {
      id: isSupabaseUuid(movement.id) ? movement.id : undefined,
      storeId: movement.storeId,
      branchId: movement.branchId,
      productId: movement.productId,
      variantId: movement.variantId,
      movementType: movement.movementType,
      quantityChange: movement.quantityChange,
      reason: movement.reason ?? null
    }
  });

  if (error) {
    return { error: error.message };
  }

  return {};
}

/**
 * Receipts use a dedicated RPC so the server atomically records the branch
 * movement and recalculates the shop's weighted average cost.
 */
export async function receiveStockWithCostToSupabase(
  movement: InventoryMovement
): Promise<{ error?: string; skippedReason?: string }> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured." };
  }

  if (!movement.storeId || !isSupabaseUuid(movement.storeId) || !isSupabaseUuid(movement.productId)) {
    return { skippedReason: "Stock receipt has no Supabase store or product UUID." };
  }

  if (!Number.isFinite(movement.quantityChange) || movement.quantityChange <= 0 || !Number.isFinite(movement.unitCost) || movement.unitCost < 0) {
    return { error: "A stock receipt needs a positive quantity and a valid unit cost." };
  }

  const { error } = await supabase.rpc("receive_stock_with_cost", {
    target_store_id: movement.storeId,
    target_product_id: movement.productId,
    target_branch_id: isSupabaseUuid(movement.branchId) ? movement.branchId : null,
    received_quantity: movement.quantityChange,
    received_unit_cost: movement.unitCost,
    receipt_reference: movement.reference ?? null,
    receipt_note: movement.reason ?? null,
    movement_id: isSupabaseUuid(movement.id) ? movement.id : null
  });

  if (error) {
    return {
      error: error.message.includes("receive_stock_with_cost")
        ? "Apply the latest daily-operations migration, then sync this stock receipt again."
        : error.message
    };
  }

  return {};
}

/**
 * A supplier is optional on a receipt. When one is selected, use the guarded
 * supplier-aware RPC; otherwise preserve the existing receipt flow so older
 * offline stock records continue to sync safely.
 */
export async function receiveStockWithSupplierToSupabase(
  movement: InventoryMovement
): Promise<{ error?: string; skippedReason?: string }> {
  // Queued variant receipt (U4b): batch RPC moves branch variant stock.
  if (movement.variantId && isSupabaseUuid(movement.variantId) && movement.storeId) {
    const result = await receiveStockBatch({
      storeId: movement.storeId,
      branchId: movement.branchId,
      supplierId: movement.supplierId,
      reference: movement.reference,
      note: movement.reason,
      lines: [{
        movementId: movement.id,
        productId: movement.productId,
        variantId: movement.variantId,
        quantity: movement.quantityChange,
        unitCost: movement.unitCost,
        expiryDate: movement.expiryDate,
        batchNumber: movement.batchNumber
      }]
    });
    if (result.unavailable) return { error: "Apply the U4b migration, then sync this variant receipt again." };
    return result.error ? { error: result.error } : {};
  }
  // Queued receipt carrying expiry/batch (U3): batch RPC captures the lot.
  // Pre-migration this errors and stays queued rather than dropping expiry.
  if ((movement.expiryDate || movement.batchNumber) && movement.storeId) {
    const result = await receiveStockBatch({
      storeId: movement.storeId,
      branchId: movement.branchId,
      supplierId: movement.supplierId,
      reference: movement.reference,
      note: movement.reason,
      lines: [{
        movementId: movement.id,
        productId: movement.productId,
        quantity: movement.quantityChange,
        unitCost: movement.unitCost,
        expiryDate: movement.expiryDate,
        batchNumber: movement.batchNumber
      }]
    });
    if (result.unavailable) return { error: "Apply the U3 expiry migration, then sync this stock receipt again." };
    return result.error ? { error: result.error } : {};
  }
  if (!movement.supplierId || !isSupabaseUuid(movement.supplierId)) {
    return receiveStockWithCostToSupabase(movement);
  }

  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured." };
  }

  if (!movement.storeId || !isSupabaseUuid(movement.storeId) || !isSupabaseUuid(movement.productId)) {
    return { skippedReason: "Stock receipt has no Supabase store or product UUID." };
  }

  const { error } = await supabase.rpc("receive_stock_with_supplier", {
    target_store_id: movement.storeId,
    target_product_id: movement.productId,
    target_branch_id: isSupabaseUuid(movement.branchId) ? movement.branchId : null,
    received_quantity: movement.quantityChange,
    received_unit_cost: movement.unitCost,
    receipt_reference: movement.reference ?? null,
    receipt_note: movement.reason ?? null,
    target_supplier_id: movement.supplierId,
    movement_id: isSupabaseUuid(movement.id) ? movement.id : null
  });

  if (error) {
    return {
      error: error.message.includes("receive_stock_with_supplier")
        ? "Apply the Myanmar retail operations migration, then sync this stock receipt again."
        : error.message
    };
  }

  return {};
}

export async function saveCounterToSupabase(
  counter: Counter,
  storeId: string | undefined
): Promise<{ error?: string; skippedReason?: string }> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured." };
  }

  if (!storeId || !isSupabaseUuid(storeId) || !isSupabaseUuid(counter.id)) {
    return { skippedReason: "Counter has no Supabase store or UUID id yet." };
  }

  const { error } = await supabase.rpc("save_store_counter", {
    target_store_id: storeId,
    target_counter_id: counter.id,
    counter_name: counter.name.trim(),
    counter_accent: counter.accent.toLowerCase()
  });

  return error ? { error: error.message } : {};
}

export async function retireCounterInSupabase(
  storeId: string | undefined,
  counterId: string,
  fallbackCounterId: string
): Promise<{ error?: string; skippedReason?: string }> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured." };
  }

  if (!isSupabaseUuid(storeId) || !isSupabaseUuid(counterId) || !isSupabaseUuid(fallbackCounterId)) {
    return { skippedReason: "Counter has no Supabase store or UUID id yet." };
  }

  const { error } = await supabase.rpc("retire_store_counter", {
    target_store_id: storeId,
    target_counter_id: counterId,
    fallback_counter_id: fallbackCounterId
  });

  return error ? { error: error.message } : {};
}

function transactionForRow(row: TransactionItemRow) {
  return Array.isArray(row.transactions) ? row.transactions[0] : row.transactions;
}

function productForMovement(row: InventoryMovementRow) {
  return Array.isArray(row.products) ? row.products[0] : row.products;
}

function inventoryMovementTypeForRow(value: string): InventoryMovement["movementType"] {
  switch (value) {
    case "purchase":
      return "receive";
    case "sale":
    case "adjustment":
    case "return":
    case "transfer":
      return value;
    default:
      return "adjustment";
  }
}

export async function listStoreActivity(
  storeId: string,
  branchId?: string,
  options: { windowDays?: number; rowCap?: number } = {}
): Promise<{ activity?: StoreActivity; error?: string }> {
  if (!isSupabaseConfigured || !supabase) {
    return { activity: { inventoryMovements: [], salesLedger: [] } };
  }

  const client = supabase;
  const branchFilter = branchId && isSupabaseUuid(branchId) ? branchId : undefined;
  const windowDays = options.windowDays ?? ACTIVITY_WINDOW_DAYS;
  const sinceIso = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const rowCap = options.rowCap ?? ACTIVITY_ROW_CAP;
  // A fresh query builder per page: builders mutate, and .range() must be
  // applied per request. Secondary id ordering keeps pages stable when
  // many rows share a created_at timestamp.
  const [salesResult, movementsResult] = await Promise.all([
    fetchAllPages<TransactionItemRow>((from, to) => {
      const query = client
        .from("transaction_items")
        .select(
          "id, transaction_id, store_id, product_id, product_name, sku, counter_id, quantity, line_total, line_cost, gross_profit, transactions!inner(id, local_id, created_at, status, branch_id)"
        )
        .eq("store_id", storeId)
        .eq("transactions.status", "completed")
        .gte("transactions.created_at", sinceIso)
        .order("created_at", { foreignTable: "transactions", ascending: false })
        .order("id", { ascending: false });
      return (branchFilter ? query.eq("transactions.branch_id", branchFilter) : query).range(from, to);
    }, ACTIVITY_PAGE_SIZE, rowCap),
    fetchAllPages<InventoryMovementRow>((from, to) => {
      const query = client
        .from("inventory_movements")
        .select("id, store_id, branch_id, product_id, variant_id, movement_type, quantity_change, quantity_after, unit_cost, supplier_id, reference, reason, created_at, products(name, sku, counter_id, cost)")
        .eq("store_id", storeId)
        .gte("created_at", sinceIso)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false });
      return (branchFilter ? query.eq("branch_id", branchFilter) : query).range(from, to);
    }, ACTIVITY_PAGE_SIZE, rowCap)
  ]);

  if (salesResult.error || movementsResult.error) {
    return { error: salesResult.error ?? movementsResult.error ?? "Could not load store activity." };
  }

  const salesLedger = salesResult.rows.flatMap((row) => {
    const transaction = transactionForRow(row);
    if (!transaction) {
      return [];
    }

    const quantity = Number(row.quantity ?? 0);
    const revenue = Number(row.line_total ?? 0);
    const cost = Number(row.line_cost ?? 0);
    return [
      {
        id: row.id,
        transactionId: transaction.local_id ?? transaction.id,
        tenantId: row.store_id,
        storeId: row.store_id,
        branchId: transaction.branch_id ?? undefined,
        productId: row.product_id ?? "manual",
        productName: row.product_name,
        sku: row.sku ?? "MANUAL",
        counterId: row.counter_id ?? "general",
        quantity,
        revenue,
        cost,
        grossProfit: Number(row.gross_profit ?? revenue - cost),
        createdAt: transaction.created_at
      } satisfies SalesLedgerEntry
    ];
  });

  const inventoryMovements = movementsResult.rows.map((row) => {
    const product = productForMovement(row);
    return {
      id: row.id,
      tenantId: row.store_id,
      storeId: row.store_id,
      branchId: row.branch_id ?? undefined,
      productId: row.product_id,
      variantId: row.variant_id ?? undefined,
      productName: product?.name ?? "Product",
      sku: product?.sku ?? "",
      counterId: product?.counter_id ?? "general",
      movementType: inventoryMovementTypeForRow(row.movement_type),
      quantityChange: Number(row.quantity_change ?? 0),
      quantityAfter: Number(row.quantity_after ?? 0),
      unitCost: Number(row.unit_cost ?? product?.cost ?? 0),
      supplierId: row.supplier_id ?? undefined,
      reason: row.reason ?? undefined,
      reference: row.reference ?? undefined,
      createdAt: row.created_at
    };
  });

  return { activity: { salesLedger, inventoryMovements, truncated: salesResult.truncated || movementsResult.truncated } };
}

/** Retire (isActive=false) or restore a product. Owner RPC, U1 migration. */
export async function setProductActiveInSupabase(
  storeId: string,
  productId: string,
  isActive: boolean
): Promise<{ error?: string; skippedReason?: string }> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured." };
  }
  if (!isSupabaseUuid(storeId) || !isSupabaseUuid(productId)) {
    return { skippedReason: "Product has no Supabase store or UUID id yet." };
  }
  const { error } = await supabase.rpc("set_product_active", {
    target_store_id: storeId,
    target_product_id: productId,
    product_is_active: isActive
  });
  return error ? { error: error.message } : {};
}

/** Retired products for the owner restore list. Owner RPC, U1 migration. */
export async function listRetiredProducts(storeId: string, branchId?: string): Promise<CatalogResult> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId)) {
    return { products: [] };
  }
  const { data, error } = await supabase.rpc("list_retired_products", {
    target_store_id: storeId,
    target_branch_id: branchId && isSupabaseUuid(branchId) ? branchId : null
  });
  if (error) return { error: error.message };
  return { products: ((data ?? []) as ProductRow[]).map(mapProduct) };
}
