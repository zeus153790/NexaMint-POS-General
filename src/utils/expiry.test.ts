import { describe, expect, it } from "vitest";
import type { Product } from "../types/pos";
import { daysUntilExpiry, expiryReportRows, expirySummary, fefoLots, lotStatus, reorderRows } from "./expiry";

const TODAY = "2026-12-20";

function product(partial: Partial<Product>): Product {
  return {
    id: "p1", name: "Milk", sku: "MILK", counterId: "general", category: "Drinks",
    price: 2000, cost: 1500, stock: 10, lowStockThreshold: 5,
    trackingModes: ["expiry"], color: "#000", ...partial
  };
}

describe("expiry helpers", () => {
  it("counts whole days to expiry", () => {
    expect(daysUntilExpiry("2026-12-20", TODAY)).toBe(0);
    expect(daysUntilExpiry("2026-12-19", TODAY)).toBe(-1);
    expect(daysUntilExpiry("2027-01-19", TODAY)).toBe(30);
    expect(daysUntilExpiry(undefined, TODAY)).toBeUndefined();
  });

  it("classifies lots against the alert window", () => {
    expect(lotStatus({ id: "a", quantity: 1, expiryDate: "2026-12-19" }, TODAY, 30)).toBe("expired");
    expect(lotStatus({ id: "a", quantity: 1, expiryDate: "2027-01-19" }, TODAY, 30)).toBe("near_expiry");
    expect(lotStatus({ id: "a", quantity: 1, expiryDate: "2027-03-01" }, TODAY, 30)).toBe("ok");
    expect(lotStatus({ id: "a", quantity: 1 }, TODAY, 30)).toBe("no_expiry");
  });

  it("orders lots FEFO with undated last", () => {
    const lots = fefoLots([
      { id: "c", quantity: 1 },
      { id: "b", quantity: 1, expiryDate: "2027-02-01" },
      { id: "a", quantity: 1, expiryDate: "2027-01-01" },
      { id: "z", quantity: 0, expiryDate: "2026-01-01" }
    ]);
    expect(lots.map((lot) => lot.id)).toEqual(["a", "b", "c"]);
  });

  it("sellable excludes expired lots but keeps the untracked pool", () => {
    const summary = expirySummary(product({
      stock: 10,
      lots: [
        { id: "old", quantity: 4, expiryDate: "2026-12-01" },
        { id: "new", quantity: 3, expiryDate: "2027-01-05" }
      ]
    }), TODAY, 30);
    expect(summary.expiredQty).toBe(4);
    expect(summary.nearExpiryQty).toBe(3);
    expect(summary.sellableQty).toBe(6); // 3 untracked + 3 fresh
    expect(summary.expiredOnly).toBe(false);
    expect(summary.fefoLot?.id).toBe("new");
  });

  it("flags expired-only stock", () => {
    const summary = expirySummary(product({
      stock: 4,
      lots: [{ id: "old", quantity: 4, expiryDate: "2026-12-01" }]
    }), TODAY, 30);
    expect(summary.sellableQty).toBe(0);
    expect(summary.expiredOnly).toBe(true);
  });

  it("no lots means everything is sellable (pre-migration tolerant)", () => {
    const summary = expirySummary(product({ stock: 7, lots: undefined }), TODAY, 30);
    expect(summary.sellableQty).toBe(7);
    expect(summary.expiredOnly).toBe(false);
  });

  it("report rows are FEFO across products with cost value", () => {
    const rows = expiryReportRows([
      product({ id: "p1", name: "B", lots: [{ id: "l1", quantity: 2, expiryDate: "2027-02-01", unitCost: 100 }] }),
      product({ id: "p2", name: "A", lots: [{ id: "l2", quantity: 3, expiryDate: "2026-12-25" }] })
    ], TODAY, 30);
    expect(rows.map((row) => row.lot.id)).toEqual(["l2", "l1"]);
    expect(rows[1].valueAtCost).toBe(200);
    expect(rows[0].daysLeft).toBe(5);
  });

  it("reorder suggests velocity cover or double threshold", () => {
    const rows = reorderRows(
      [
        product({ id: "p1", name: "Fast", stock: 2, lowStockThreshold: 5 }),
        product({ id: "p2", name: "Slow", stock: 0, lowStockThreshold: 4 }),
        product({ id: "p3", name: "Fine", stock: 50, lowStockThreshold: 5 })
      ],
      [{ productId: "p1", quantity: 300, createdAt: "2026-12-10T00:00:00Z" }],
      TODAY
    );
    expect(rows.map((row) => row.product.id)).toEqual(["p2", "p1"]);
    // Fast: 300/30*14=140 cover - 2 in stock = 138.
    expect(rows[1].suggestedQty).toBe(138);
    // Slow: no sales, refill to 2x threshold = 8.
    expect(rows[0].suggestedQty).toBe(8);
  });
});
