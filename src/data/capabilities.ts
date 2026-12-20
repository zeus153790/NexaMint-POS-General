import type { PosModule } from "../types/pos";

/**
 * Modules included in the retail package today. Each one has a working UI,
 * client-side flow, and a backing persistence path. Keep this list deliberately
 * conservative: a feature is not sellable just because its schema exists.
 */
export const SELLABLE_POS_MODULES = [
  "manual_sales",
  "camera_scan",
  "hardware_scan",
  "variants",
  "counters",
  "customers",
  "suppliers",
  "reports",
  "multi_branch",
  "browser_print",
  "escpos_print",
  "expense_management",
  "profit_loss_reports",
  "open_orders",
  "business_calculator",
  "business_targets",
  "khaata",
  "wholesale"
] as const satisfies readonly PosModule[];

export const PLANNED_POS_MODULES = [
  "companion_scanner",
  "batch_expiry",
  "serial_warranty",
  "loyalty",
  "promotions"
] as const satisfies readonly PosModule[];

export const sellableModuleSet = new Set<PosModule>(SELLABLE_POS_MODULES);

export function isSellableModule(module: PosModule) {
  return sellableModuleSet.has(module);
}

/** Avoid issuing a new client a collection of unfinished module switches. */
export function supportedModules(modules: readonly PosModule[]): PosModule[] {
  const uniqueModules = Array.from(new Set(modules));
  const supported: PosModule[] = uniqueModules.filter(isSellableModule);
  return supported.length ? supported : (["manual_sales", "browser_print"] as PosModule[]);
}
