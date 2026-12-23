import type { SessionRole } from "../types/pos";

/**
 * Single source of truth for which workspace views each session role may
 * open. App.tsx previously kept two hand-written lists (the visibleView
 * resolver and the redirect guard effect) and they drifted: "activity" was
 * in the resolver but missing from the guard, so clicking Activity as the
 * shop owner immediately bounced back to Reports. Both places now call
 * these helpers, and viewAccess.test.ts pins every role's views.
 */

export type PosView =
  | "admin"
  | "pos"
  | "products"
  | "inventory"
  | "reports"
  | "financial"
  | "tools"
  | "returns"
  | "settings"
  | "sync"
  | "team"
  | "branches"
  | "orders"
  | "shifts"
  | "activity";

// Owner selling (Batch C): the owner-operator gets the Sell view with
// their own owner cash shift; held/payment access is owner-scoped on the
// server, so no cashier privilege leaks either way.
export const SHOP_OWNER_VIEWS: readonly PosView[] = [
  "pos",
  "orders",
  "products",
  "inventory",
  "reports",
  "financial",
  "tools",
  "shifts",
  "team",
  "activity",
  "branches",
  "settings",
  "sync"
];

// Shift is a first-class cashier tab (2026-12-21 compact redesign): the
// full shift panel left the Sell screen, so every cashier — not only
// managers — must be able to open it to open/close their drawer.
export const CASHIER_VIEWS: readonly PosView[] = ["pos", "orders", "shifts", "sync"];

/** Extra views a manager-role cashier terminal may open. */
export const MANAGER_TERMINAL_VIEWS: readonly PosView[] = ["returns"];

export function isViewAllowed(
  role: SessionRole,
  view: PosView,
  canProcessReturns: boolean
): boolean {
  if (role === "super_admin") return view === "admin";
  if (role === "shop_owner") return SHOP_OWNER_VIEWS.includes(view);
  return (
    CASHIER_VIEWS.includes(view) ||
    (canProcessReturns && MANAGER_TERMINAL_VIEWS.includes(view))
  );
}

/** Landing view when a session starts or a disallowed view is requested. */
export function defaultViewForRole(role: SessionRole): PosView {
  if (role === "super_admin") return "admin";
  if (role === "shop_owner") return "reports";
  return "pos";
}

export function resolveVisibleView(
  role: SessionRole,
  activeView: PosView,
  canProcessReturns: boolean
): PosView {
  return isViewAllowed(role, activeView, canProcessReturns)
    ? activeView
    : defaultViewForRole(role);
}
