import { isSupabaseUuid } from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";

/**
 * U4b wholesale/pack/variants + super-admin billing RPCs. Tolerant
 * pre-migration: missing functions return { unavailable: true } so the UI
 * explains instead of breaking; nothing is silently dropped.
 */

interface Result<T> {
  data?: T;
  error?: string;
  unavailable?: boolean;
}

function isMissingFunction(message: string, fn: string) {
  return message.includes(fn) || message.includes("Could not find the function") || message.includes("PGRST202");
}

function unavailableStore(storeId: string) {
  return !isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId);
}

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<Result<T>> {
  const { data, error } = await supabase!.rpc(fn, args);
  if (error) return isMissingFunction(error.message, fn) ? { unavailable: true } : { error: error.message };
  return { data: data as T };
}

export interface SaveVariantInput {
  id?: string;
  productId: string;
  branchId?: string;
  label: string;
  sku: string;
  barcode?: string;
  price?: number;
  wholesalePrice?: number;
  /** Branch stock to set (owner adjustment, audit-logged server-side). */
  stock?: number;
  isActive?: boolean;
}

export async function saveProductVariant(storeId: string, input: SaveVariantInput): Promise<Result<string>> {
  if (unavailableStore(storeId) || !isSupabaseUuid(input.productId)) return { unavailable: true };
  return rpc<string>("save_product_variant", {
    target_store_id: storeId,
    target_product_id: input.productId,
    target_variant_id: input.id && isSupabaseUuid(input.id) ? input.id : null,
    target_branch_id: input.branchId && isSupabaseUuid(input.branchId) ? input.branchId : null,
    variant_label: input.label.trim(),
    variant_sku: input.sku.trim(),
    variant_barcode: input.barcode?.trim() || null,
    variant_price: input.price ?? null,
    variant_wholesale_price: input.wholesalePrice ?? null,
    variant_stock: input.stock ?? null,
    variant_is_active: input.isActive ?? true
  });
}

export async function setCustomerPriceTier(
  storeId: string,
  customerId: string,
  tier: "retail" | "wholesale"
): Promise<Result<null>> {
  if (unavailableStore(storeId) || !isSupabaseUuid(customerId)) return { unavailable: true };
  return rpc("set_customer_price_tier", {
    target_store_id: storeId,
    target_customer_id: customerId,
    price_tier_value: tier
  });
}

export async function setCustomerProductPrice(
  storeId: string,
  customerId: string,
  productId: string,
  price: number | null
): Promise<Result<null>> {
  if (unavailableStore(storeId) || !isSupabaseUuid(customerId) || !isSupabaseUuid(productId)) {
    return { unavailable: true };
  }
  return rpc("set_customer_product_price", {
    target_store_id: storeId,
    target_customer_id: customerId,
    target_product_id: productId,
    override_price: price
  });
}

export async function listCustomerProductPrices(
  storeId: string,
  customerId: string
): Promise<Result<Map<string, number>>> {
  if (unavailableStore(storeId) || !isSupabaseUuid(customerId)) return { unavailable: true };
  const result = await rpc<Array<{ product_id: string; price: number | string }>>(
    "list_customer_product_prices",
    { target_store_id: storeId, target_customer_id: customerId }
  );
  if (!result.data) return { error: result.error, unavailable: result.unavailable };
  return { data: new Map(result.data.map((row) => [row.product_id, Number(row.price)])) };
}

/**
 * Terminal override lookup for the payment modal. Cached per customer in
 * localStorage so a wholesale regular still gets their prices offline;
 * the server recomputes the same override at sync.
 */
export async function listTerminalCustomerPrices(
  storeId: string,
  terminalToken: string,
  customerId: string
): Promise<Map<string, number>> {
  const cacheKey = `nexamint-customer-prices:${storeId}:${customerId}`;
  const cached = (): Map<string, number> => {
    try {
      const raw = localStorage.getItem(cacheKey);
      return raw ? new Map(Object.entries(JSON.parse(raw) as Record<string, number>)) : new Map();
    } catch {
      return new Map();
    }
  };
  if (unavailableStore(storeId) || !terminalToken || !isSupabaseUuid(customerId)) return cached();
  const result = await rpc<Array<{ product_id: string; price: number | string }>>(
    "list_terminal_customer_prices",
    { target_store_id: storeId, terminal_token: terminalToken, target_customer_id: customerId }
  );
  if (!result.data) return cached();
  const prices = new Map(result.data.map((row) => [row.product_id, Number(row.price)]));
  try {
    localStorage.setItem(cacheKey, JSON.stringify(Object.fromEntries(prices)));
  } catch {
    // Cache is best-effort only.
  }
  return prices;
}

// ---------------------------------------------------------- billing
export interface PlatformInvoice {
  id: string;
  clientId: string;
  periodStart?: string;
  periodEnd?: string;
  amount: number;
  status: "draft" | "issued" | "paid" | "void";
  dueDate?: string;
  paidAt?: string;
  paymentMethod?: string;
  reference?: string;
  note?: string;
  createdAt: string;
}

interface InvoiceRow {
  id: string;
  client_id: string;
  period_start: string | null;
  period_end: string | null;
  amount: number | string;
  status: PlatformInvoice["status"];
  due_date: string | null;
  paid_at: string | null;
  payment_method: string | null;
  reference: string | null;
  note: string | null;
  created_at: string;
}

function mapInvoice(row: InvoiceRow): PlatformInvoice {
  return {
    id: row.id,
    clientId: row.client_id,
    periodStart: row.period_start ?? undefined,
    periodEnd: row.period_end ?? undefined,
    amount: Number(row.amount),
    status: row.status,
    dueDate: row.due_date ?? undefined,
    paidAt: row.paid_at ?? undefined,
    paymentMethod: row.payment_method ?? undefined,
    reference: row.reference ?? undefined,
    note: row.note ?? undefined,
    createdAt: row.created_at
  };
}

export async function listPlatformInvoices(clientId: string): Promise<Result<PlatformInvoice[]>> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(clientId)) return { unavailable: true };
  const result = await rpc<InvoiceRow[]>("list_platform_invoices", { target_client_id: clientId });
  if (!result.data) return { error: result.error, unavailable: result.unavailable };
  return { data: result.data.map(mapInvoice) };
}

export async function createPlatformInvoice(input: {
  clientId: string;
  amount: number;
  periodStart?: string;
  periodEnd?: string;
  dueDate?: string;
  note?: string;
  clientInvoiceId: string;
}): Promise<Result<string>> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(input.clientId)) return { unavailable: true };
  return rpc<string>("create_platform_invoice", {
    target_client_id: input.clientId,
    invoice_amount: input.amount,
    invoice_period_start: input.periodStart || null,
    invoice_period_end: input.periodEnd || null,
    invoice_due_date: input.dueDate || null,
    invoice_note: input.note?.trim() || null,
    client_invoice_id: input.clientInvoiceId
  });
}

export async function recordPlatformInvoicePayment(input: {
  invoiceId: string;
  method: string;
  reference?: string;
  extendPeriodEnd?: string;
}): Promise<Result<null>> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(input.invoiceId)) return { unavailable: true };
  return rpc("record_platform_invoice_payment", {
    target_invoice_id: input.invoiceId,
    payment_method_value: input.method,
    payment_reference: input.reference?.trim() || null,
    extend_period_end: input.extendPeriodEnd || null
  });
}

export async function voidPlatformInvoice(invoiceId: string): Promise<Result<null>> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(invoiceId)) return { unavailable: true };
  return rpc("void_platform_invoice", { target_invoice_id: invoiceId });
}

export async function updatePlatformSubscription(input: {
  clientId: string;
  plan: string;
  status: string;
  currentPeriodEnd?: string;
  graceDays: number;
  monthlyPrice?: number;
}): Promise<Result<null>> {
  if (!isSupabaseConfigured || !supabase || !isSupabaseUuid(input.clientId)) return { unavailable: true };
  return rpc("update_platform_subscription", {
    target_client_id: input.clientId,
    plan_value: input.plan,
    subscription_status_value: input.status,
    current_period_end_value: input.currentPeriodEnd || null,
    grace_days_value: input.graceDays,
    monthly_price_value: input.monthlyPrice ?? null
  });
}
