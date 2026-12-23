import type { PosView } from "./viewAccess";

/**
 * Compact-UX navigation grouping (docs/ux-system-plan.md).
 *
 * Hick's law + chunking: twelve flat owner items become four labelled
 * groups so the eye scans a group first, then one item inside it. View ids
 * and module/role gating are unchanged — grouping is placement only, and
 * App.tsx filters each group by the same module rules as before, dropping
 * groups that end up empty.
 *
 * Cashier order is thumb-first and fixed: Sell, Held, (Returns for manager
 * terminals), Shift, Offline — the daily loop left to right.
 */

export type NavGroupId = "daily" | "inventory" | "money" | "manage" | "till" | "platform";

export interface NavGroup {
  id: NavGroupId;
  views: readonly PosView[];
}

export const OWNER_NAV_GROUPS: readonly NavGroup[] = [
  { id: "daily", views: ["pos", "orders", "shifts", "activity", "sync"] },
  { id: "inventory", views: ["products", "inventory"] },
  { id: "money", views: ["reports", "financial", "tools"] },
  { id: "manage", views: ["team", "branches", "settings"] }
];

export const CASHIER_NAV_VIEWS: readonly PosView[] = ["pos", "orders", "shifts", "sync"];

/** Manager terminals insert Returns between Held and Shift. */
export const MANAGER_NAV_VIEWS: readonly PosView[] = [
  "pos",
  "orders",
  "returns",
  "shifts",
  "sync"
];

export const PLATFORM_NAV_VIEWS: readonly PosView[] = ["admin"];

/**
 * Payment method hierarchy: the four tenders a Myanmar minimart takes all
 * day are primary tiles; the rest stay visible as a compact secondary row
 * (recognition over recall — nothing hides behind a "more" tap).
 */
export const PRIMARY_PAYMENT_METHODS = ["cash", "mmqr", "kbzpay", "wavepay"] as const;

export function isPrimaryPaymentMethod(method: string): boolean {
  return (PRIMARY_PAYMENT_METHODS as readonly string[]).includes(method);
}
