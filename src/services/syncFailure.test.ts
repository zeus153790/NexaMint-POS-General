import { describe, expect, it } from "vitest";
import {
  canDiscardSale,
  canRetrySale,
  classifySyncFailure,
  isSyncableSaleStatus,
  statusAfterSyncFailure
} from "./syncFailure";

describe("sync failure classification (poison queue)", () => {
  it("dead-letters permanent server validation failures", () => {
    const permanent = [
      "Transaction totals do not match its items",
      "Payment total does not match the transaction total",
      "Transaction rounding adjustment does not match its totals",
      "Transaction tax does not match this store checkout setting",
      "Product was not found, is inactive, or does not have enough stock",
      "Variant was not found, is inactive, or does not have enough stock",
      "Only a manager can approve a cashier discount",
      "Transaction counter does not belong to this store",
      "Customer does not belong to this shop",
      "Saved receipt customer cannot be changed by a sync retry",
      "A terminal cannot submit sales for another branch",
      "Cash shift does not belong to the terminal branch",
      "The checkout cart changed from the held order. Save or reload it before payment",
      "This open order is no longer available for checkout",
      "Payment method is not supported",
      "Credit limit exceeded for this customer",
      "Credit sale needs a customer on the khaata",
      "Credit is not enabled for this customer",
      "Credit customer was not found in this shop",
      "This sale belongs to a local-only client. Provision the client in Supabase before syncing.",
      "An open cash shift is required before a cashier can complete a sale",
      // Batch B: out-of-policy queued price + U2-U4 validation errors
      // dead-letter for manager review instead of retrying forever.
      "Queued price changed too much for Rice 1kg: manager review required before this sale can sync",
      "Expired stock cannot be sold: Milk",
      "Wholesale pricing is not allowed for this sale",
      "Pack selling is not configured for this product",
      "Insufficient stock at this branch",
      "Variant does not have enough stock at this branch",
      // Batch C manual-item gate.
      "Manual item needs manager approval before payment",
      "Manual items are not enabled for this shop",
      "An open cash shift is required before completing a sale"
    ];
    for (const message of permanent) {
      expect(classifySyncFailure(message), message).toBe("permanent");
      expect(statusAfterSyncFailure(message), message).toBe("dead_letter");
    }
  });

  it("keeps recoverable failures retrying", () => {
    const transient = [
      // Wrong cashier logged in, or a pre-S1 server rejecting a closed
      // shift: the right session / the S1 migration makes this succeed.
      "Cash shift is not open for this cashier and terminal",
      "Cashier terminal session is invalid, expired, or does not belong to this shop",
      "Store access denied",
      "Sales must be completed from a registered cashier terminal with an open cash shift",
      "Failed to fetch",
      "Network request timed out",
      "Supabase did not return a transaction id.",
      "some brand new server error we have never seen",
      "",
      undefined,
      null
    ];
    for (const message of transient) {
      expect(classifySyncFailure(message), String(message)).toBe("transient");
      expect(statusAfterSyncFailure(message), String(message)).toBe("failed");
    }
  });

  it("automatic sync skips synced and dead-lettered sales only", () => {
    expect(isSyncableSaleStatus("queued")).toBe(true);
    expect(isSyncableSaleStatus("syncing")).toBe(true);
    expect(isSyncableSaleStatus("failed")).toBe(true);
    expect(isSyncableSaleStatus("synced")).toBe(false);
    expect(isSyncableSaleStatus("dead_letter")).toBe(false);
  });

  it("only failed or dead-lettered sales can be retried or discarded", () => {
    for (const status of ["queued", "syncing", "synced"] as const) {
      expect(canDiscardSale(status), status).toBe(false);
      expect(canRetrySale(status), status).toBe(false);
    }
    for (const status of ["failed", "dead_letter"] as const) {
      expect(canDiscardSale(status), status).toBe(true);
      expect(canRetrySale(status), status).toBe(true);
    }
  });
});
