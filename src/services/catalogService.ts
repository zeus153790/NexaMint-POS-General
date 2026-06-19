import { isSupabaseConfigured, supabase } from "./supabase";
import type { InventoryMovement, Product } from "../types/pos";

interface ProductRow {
  id: string;
  store_id: string;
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
  custom_fields: { color?: string; category?: string } | null;
}

function isUuid(value: string | undefined) {
  return Boolean(value?.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i));
}

function mapProduct(row: ProductRow): Product {
  return {
    id: row.id,
    tenantId: row.store_id,
    storeId: row.store_id,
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
    color: row.custom_fields?.color ?? "#0f766e"
  };
}

export async function listStoreProducts(storeId: string): Promise<{ products?: Product[]; error?: string }> {
  if (!isSupabaseConfigured || !supabase) {
    return { products: [] };
  }

  const { data, error } = await supabase
    .from("products")
    .select(
      "id, store_id, counter_id, name, name_mm, sku, barcode, qr_code, price, cost, stock, low_stock_threshold, tracking_modes, custom_fields"
    )
    .eq("store_id", storeId)
    .eq("is_active", true)
    .order("created_at", { ascending: false });

  if (error) {
    return { error: error.message };
  }

  return { products: ((data ?? []) as ProductRow[]).map(mapProduct) };
}

export async function saveProductToSupabase(product: Product): Promise<{ error?: string; skippedReason?: string }> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured." };
  }

  if (!product.storeId || !isUuid(product.id)) {
    return { skippedReason: "Product has no Supabase store or UUID id yet." };
  }

  const { error } = await supabase.from("products").upsert({
    id: product.id,
    store_id: product.storeId,
    counter_id: isUuid(product.counterId) ? product.counterId : null,
    name: product.name,
    name_mm: product.nameMm ?? null,
    sku: product.sku,
    barcode: product.barcode ?? null,
    qr_code: product.qrCode ?? null,
    price: product.price,
    cost: product.cost,
    stock: 0,
    low_stock_threshold: product.lowStockThreshold,
    tracking_modes: product.trackingModes,
    custom_fields: {
      color: product.color,
      category: product.category
    }
  });

  if (error) {
    return { error: error.message };
  }

  if (product.stock > 0) {
    const { error: movementError } = await supabase.rpc("record_inventory_movement", {
      movement_payload: {
        storeId: product.storeId,
        productId: product.id,
        movementType: "receive",
        quantityChange: product.stock,
        reason: "Opening stock"
      }
    });

    if (movementError) {
      return { error: movementError.message };
    }
  }

  return {};
}

export async function saveInventoryMovementToSupabase(
  movement: InventoryMovement
): Promise<{ error?: string; skippedReason?: string }> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured." };
  }

  if (!movement.storeId || !isUuid(movement.productId)) {
    return { skippedReason: "Movement has no Supabase store or product UUID." };
  }

  const { error } = await supabase.rpc("record_inventory_movement", {
    movement_payload: {
      storeId: movement.storeId,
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
