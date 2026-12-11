import { describe, expect, it } from "vitest";
import type { OpenOrder } from "../types/pos";
import { matchesOrderView, pendingCheckoutOrder, shouldSyncOpenOrderBeforeCheckout } from "./openOrderService";

function makeOrder(overrides: Partial<OpenOrder> = {}): OpenOrder {
  return {
    id: "order-local-1",
    localId: "order-local-1",
    storeId: "store-1",
    branchId: "branch-1",
    orderNumber: "LOCAL-1",
    status: "completed",
    version: 1,
    items: [],
    subtotal: 0,
    discount: 0,
    tax: 0,
    total: 0,
    createdAt: "2026-12-11T00:00:00.000Z",
    updatedAt: "2026-12-11T00:00:00.000Z",
    syncStatus: "synced",
    ...overrides
  };
}

describe("held order checkout recovery", () => {
  it("keeps an unconfirmed checkout visible as non-resumable pending work", () => {
    const order = makeOrder({ checkoutLocalId: "transaction-1", syncStatus: "synced" });
    const pending = pendingCheckoutOrder(order, "queued");

    expect(pending).toMatchObject({
      status: "open",
      checkoutLocalId: "transaction-1",
      syncStatus: "local"
    });
    expect(matchesOrderView(pending!, false)).toBe(true);
    expect(pendingCheckoutOrder(order, "failed")?.syncStatus).toBe("failed");
    expect(pendingCheckoutOrder(order, "synced")).toBeUndefined();
  });

  it("does not reopen a server-backed completed order during checkout retry", () => {
    expect(shouldSyncOpenOrderBeforeCheckout(makeOrder({
      serverId: "11111111-1111-4111-8111-111111111111",
      checkoutLocalId: "transaction-1"
    }))).toBe(false);
    expect(shouldSyncOpenOrderBeforeCheckout(makeOrder({
      checkoutLocalId: "transaction-1"
    }))).toBe(true);
  });
});
