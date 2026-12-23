import { describe, expect, it } from "vitest";
import type { OpenOrder } from "../types/pos";
import { isMissingRpcError, matchesOrderView, mergeOpenOrders, pendingCheckoutOrder, shouldSyncOpenOrderBeforeCheckout } from "./openOrderService";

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

describe("cross-device held order merge (device A -> device B)", () => {
  const held = (overrides: Partial<OpenOrder> = {}): OpenOrder =>
    makeOrder({ status: "held", branchId: "branch-1", ...overrides });

  it("device B sees device A's newly held order from the server list", () => {
    const fromA = held({ id: "srv-1", localId: "a-1", serverId: "srv-1", version: 1 });
    const { orders, tombstonedLocalIds } = mergeOpenOrders([fromA], [], "branch-1", false, new Map());
    expect(orders.map((o) => o.localId)).toEqual(["a-1"]);
    expect(tombstonedLocalIds).toEqual([]);
  });

  it("update on A (higher version) replaces B's stale local copy", () => {
    const remote = held({ id: "srv-1", localId: "a-1", serverId: "srv-1", version: 3, total: 9000 });
    const staleLocal = held({ id: "srv-1", localId: "a-1", serverId: "srv-1", version: 2, total: 7000 });
    const { orders } = mergeOpenOrders([remote], [staleLocal], "branch-1", false, new Map());
    expect(orders[0].version).toBe(3);
    expect(orders[0].total).toBe(9000);
  });

  it("cancel/checkout on A tombstones B's ghost copy instead of showing it held", () => {
    const ghost = held({ id: "srv-1", localId: "a-1", serverId: "srv-1", version: 2 });
    const { orders, tombstonedLocalIds } = mergeOpenOrders([], [ghost], "branch-1", false, new Map());
    expect(orders).toEqual([]);
    expect(tombstonedLocalIds).toEqual(["a-1"]);
  });

  it("unsynced local edit older than server version does not overwrite A", () => {
    const remote = held({ id: "srv-1", localId: "a-1", serverId: "srv-1", version: 5, total: 9000 });
    const localEdit = held({ id: "srv-1", localId: "a-1", serverId: "srv-1", version: 4, total: 1, syncStatus: "failed" });
    const { orders, tombstonedLocalIds } = mergeOpenOrders([remote], [localEdit], "branch-1", false, new Map());
    expect(orders[0].total).toBe(9000);
    expect(tombstonedLocalIds).toEqual(["a-1"]);
  });

  it("orders from another branch never leak into this branch queue", () => {
    const otherBranch = held({ id: "srv-2", localId: "b-1", serverId: "srv-2", branchId: "branch-2" });
    const localOther = held({ localId: "b-2", branchId: "branch-2", syncStatus: "local" });
    const { orders } = mergeOpenOrders([], [otherBranch, localOther], "branch-1", false, new Map());
    expect(orders).toEqual([]);
  });

  it("history view does not tombstone active local orders", () => {
    const active = held({ id: "srv-1", localId: "a-1", serverId: "srv-1" });
    const { tombstonedLocalIds } = mergeOpenOrders([], [active], "branch-1", true, new Map());
    expect(tombstonedLocalIds).toEqual([]);
  });
});

describe("claim RPC pre-migration tolerance (Batch B F10)", () => {
  it("treats a missing claim_open_order function as unavailable, not an error", () => {
    expect(isMissingRpcError(
      "Could not find the function public.claim_open_order in the schema cache",
      "claim_open_order"
    )).toBe(true);
    expect(isMissingRpcError("PGRST202", "claim_open_order")).toBe(true);
    expect(isMissingRpcError(
      "This held order is in use on another terminal (Cashier Two).",
      "claim_open_order"
    )).toBe(false);
    expect(isMissingRpcError(undefined, "claim_open_order")).toBe(false);
  });
});
