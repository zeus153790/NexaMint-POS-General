import { describe, expect, it } from "vitest";
import {
  SHOP_OWNER_VIEWS,
  defaultViewForRole,
  isViewAllowed,
  resolveVisibleView,
  type PosView
} from "./viewAccess";

const ALL_VIEWS: PosView[] = [
  "admin", "pos", "products", "inventory", "reports", "financial", "tools",
  "returns", "settings", "sync", "team", "branches", "orders", "shifts",
  "activity"
];

describe("view access", () => {
  it("lets the shop owner sell (Batch C owner-sell) without cashier views leaking", () => {
    expect(isViewAllowed("shop_owner", "pos", false)).toBe(true);
    expect(resolveVisibleView("shop_owner", "pos", false)).toBe("pos");
    expect(isViewAllowed("shop_owner", "returns", false)).toBe(false);
    expect(isViewAllowed("client", "products", true)).toBe(false);
  });

  it("lets the shop owner open Activity (regression: bounced to Reports)", () => {
    expect(isViewAllowed("shop_owner", "activity", false)).toBe(true);
    expect(resolveVisibleView("shop_owner", "activity", false)).toBe("activity");
  });

  it("allows every owner nav view for the shop owner and nothing else", () => {
    for (const view of ALL_VIEWS) {
      expect(isViewAllowed("shop_owner", view, false)).toBe(
        SHOP_OWNER_VIEWS.includes(view)
      );
      expect(resolveVisibleView("shop_owner", view, false)).toBe(
        SHOP_OWNER_VIEWS.includes(view) ? view : "reports"
      );
    }
  });

  it("keeps cashiers on sell/held/shift/offline, managers also returns", () => {
    for (const view of ALL_VIEWS) {
      const cashierAllowed = ["pos", "orders", "shifts", "sync"].includes(view);
      expect(isViewAllowed("client", view, false)).toBe(cashierAllowed);
      expect(isViewAllowed("client", view, true)).toBe(
        cashierAllowed || view === "returns"
      );
    }
    // Shift tab regression: a plain cashier opens Shift without bouncing.
    expect(resolveVisibleView("client", "shifts", false)).toBe("shifts");
    expect(resolveVisibleView("client", "activity", true)).toBe("pos");
    expect(resolveVisibleView("client", "products", false)).toBe("pos");
  });

  it("keeps the super admin on the platform admin view", () => {
    for (const view of ALL_VIEWS) {
      expect(isViewAllowed("super_admin", view, false)).toBe(view === "admin");
      expect(resolveVisibleView("super_admin", view, false)).toBe("admin");
    }
  });

  it("defaults each role to its landing view", () => {
    expect(defaultViewForRole("super_admin")).toBe("admin");
    expect(defaultViewForRole("shop_owner")).toBe("reports");
    expect(defaultViewForRole("client")).toBe("pos");
  });
});
