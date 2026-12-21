import { describe, expect, it } from "vitest";
import {
  CASHIER_NAV_VIEWS,
  MANAGER_NAV_VIEWS,
  OWNER_NAV_GROUPS,
  PLATFORM_NAV_VIEWS,
  isPrimaryPaymentMethod
} from "./navGroups";
import { SHOP_OWNER_VIEWS } from "./viewAccess";

describe("nav grouping", () => {
  it("groups every owner view exactly once, in Daily/Inventory/Money/Manage order", () => {
    expect(OWNER_NAV_GROUPS.map((group) => group.id)).toEqual([
      "daily",
      "inventory",
      "money",
      "manage"
    ]);
    const grouped = OWNER_NAV_GROUPS.flatMap((group) => [...group.views]);
    expect([...grouped].sort()).toEqual([...SHOP_OWNER_VIEWS].sort());
    expect(new Set(grouped).size).toBe(grouped.length);
  });

  it("keeps the cashier thumb order Sell/Held/Shift/Offline", () => {
    expect(CASHIER_NAV_VIEWS).toEqual(["pos", "orders", "shifts", "sync"]);
    expect(MANAGER_NAV_VIEWS).toEqual(["pos", "orders", "returns", "shifts", "sync"]);
    expect(PLATFORM_NAV_VIEWS).toEqual(["admin"]);
  });

  it("marks only Cash/MMQR/KBZPay/WavePay as primary payment tiles", () => {
    for (const method of ["cash", "mmqr", "kbzpay", "wavepay"]) {
      expect(isPrimaryPaymentMethod(method)).toBe(true);
    }
    for (const method of ["aya_pay", "cb_pay", "bank_transfer", "credit", "split"]) {
      expect(isPrimaryPaymentMethod(method)).toBe(false);
    }
  });
});
