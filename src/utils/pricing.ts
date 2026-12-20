import type { CartItem, Product, ProductVariant } from "../types/pos";

/**
 * Wholesale / pack / variant price resolution (U4b). The server recomputes
 * the same rules in record_offline_transaction_base; keep both in step:
 * customer override > variant wholesale > product wholesale (wholesale
 * tier only); variant absolute price > product price + priceDelta.
 */

export type PriceTier = "retail" | "wholesale";

export function variantRetailPrice(product: Product, variant?: ProductVariant): number {
  if (variant?.price !== undefined && Number.isFinite(variant.price)) return variant.price;
  return product.price + (variant?.priceDelta ?? 0);
}

export function resolveUnitPrice(input: {
  product: Product;
  variant?: ProductVariant;
  tier: PriceTier;
  customerOverride?: number;
}): number {
  if (input.customerOverride !== undefined && Number.isFinite(input.customerOverride)) {
    return input.customerOverride;
  }
  if (input.tier === "wholesale") {
    if (input.variant?.wholesalePrice !== undefined && Number.isFinite(input.variant.wholesalePrice)) {
      return input.variant.wholesalePrice;
    }
    if (input.product.wholesalePrice !== undefined && Number.isFinite(input.product.wholesalePrice)) {
      return input.product.wholesalePrice;
    }
  }
  return variantRetailPrice(input.product, input.variant);
}

export function hasPack(product: Product): boolean {
  return Boolean(
    product.packSize && product.packSize > 1 && product.packPrice !== undefined && product.packPrice >= 0
  );
}

/** Base units a cart line moves out of stock (packs count packSize each). */
export function lineBaseQuantity(line: Pick<CartItem, "quantity" | "unitType" | "packSize">): number {
  return line.unitType === "pack" ? line.quantity * (line.packSize ?? 1) : line.quantity;
}

/**
 * Reprice cart lines for a tier / customer overrides. Pack and manual
 * lines keep their price; lines whose product left the catalog keep
 * theirs too (the server will reject them at sync as before).
 */
export function repriceCart(
  cart: CartItem[],
  products: Product[],
  tier: PriceTier,
  overrides?: Map<string, number>
): CartItem[] {
  return cart.map((line) => {
    if (line.productId === "manual" || line.unitType === "pack") return line;
    const product = products.find((item) => item.id === line.productId);
    if (!product) return line;
    const variant = line.variantId
      ? product.variants?.find((item) => item.id === line.variantId)
      : undefined;
    const unitPrice = resolveUnitPrice({
      product,
      variant,
      tier,
      customerOverride: overrides?.get(line.productId)
    });
    return unitPrice === line.unitPrice ? line : { ...line, unitPrice };
  });
}

export interface PlanModules {
  starter: string[];
  growth: string[];
  pro: string[];
  enterprise: string[];
}

/** Module gating by plan (U4b). Mirrored in SQL app.plan_modules(). */
export const PLAN_MODULES: PlanModules = {
  starter: [
    "manual_sales", "camera_scan", "hardware_scan", "counters", "customers",
    "reports", "browser_print", "escpos_print"
  ],
  growth: [
    "manual_sales", "camera_scan", "hardware_scan", "counters", "customers",
    "reports", "browser_print", "escpos_print", "variants", "suppliers",
    "khaata", "expense_management", "open_orders", "business_calculator",
    "business_targets"
  ],
  pro: [
    "manual_sales", "camera_scan", "hardware_scan", "counters", "customers",
    "reports", "browser_print", "escpos_print", "variants", "suppliers",
    "khaata", "expense_management", "open_orders", "business_calculator",
    "business_targets", "wholesale", "multi_branch", "profit_loss_reports"
  ],
  enterprise: [
    "manual_sales", "camera_scan", "hardware_scan", "counters", "customers",
    "reports", "browser_print", "escpos_print", "variants", "suppliers",
    "khaata", "expense_management", "open_orders", "business_calculator",
    "business_targets", "wholesale", "multi_branch", "profit_loss_reports"
  ]
};

export function planAllowsModule(plan: string, module: string): boolean {
  const modules = PLAN_MODULES[plan as keyof PlanModules];
  return modules ? modules.includes(module) : false;
}

/**
 * Subscription gate (U4b): suspended/cancelled shops cannot open; a shop
 * past its period end keeps selling through its grace days, then stops.
 * Absent billing fields (pre-migration) never block a shop.
 */
export function subscriptionAllowsOpen(
  client: {
    subscriptionStatus?: string;
    currentPeriodEnd?: string;
    graceDays?: number;
    trialEndsAt?: string;
  },
  now: Date = new Date()
): boolean {
  if (client.subscriptionStatus === "suspended" || client.subscriptionStatus === "cancelled") {
    return false;
  }
  const periodEnd = client.currentPeriodEnd || client.trialEndsAt;
  if (!periodEnd) return true;
  const end = new Date(periodEnd).getTime();
  if (!Number.isFinite(end)) return true;
  const graceMs = Math.max(0, client.graceDays ?? 0) * 86_400_000;
  return now.getTime() <= end + graceMs;
}
