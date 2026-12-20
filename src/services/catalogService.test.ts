import { describe, expect, it, vi } from "vitest";
import { ACTIVITY_ROW_CAP, ACTIVITY_WINDOW_DAYS, catalogFingerprint, fetchAllPages } from "./catalogService";
import type { Product } from "../types/pos";

function mockFetcher(totalRows: number) {
  const all = Array.from({ length: totalRows }, (_, index) => ({ id: index }));
  return vi.fn(async (from: number, to: number) => ({
    data: all.slice(from, to + 1),
    error: null
  }));
}

describe("fetchAllPages", () => {
  it("pages past the 1,000-row PostgREST cap until a short page", async () => {
    const fetchPage = mockFetcher(2500);
    const result = await fetchAllPages(fetchPage, 1000, 20000);
    expect(result.rows).toHaveLength(2500);
    expect(result.truncated).toBe(false);
    expect(fetchPage.mock.calls).toEqual([
      [0, 999],
      [1000, 1999],
      [2000, 2999]
    ]);
  });

  it("stops at the cap and reports truncation when more rows exist", async () => {
    const fetchPage = mockFetcher(5000);
    const result = await fetchAllPages(fetchPage, 1000, 3000);
    expect(result.rows).toHaveLength(3000);
    expect(result.truncated).toBe(true);
    // Final call is the 1-row probe past the cap.
    expect(fetchPage.mock.calls.at(-1)).toEqual([3000, 3000]);
  });

  it("does not report truncation when history ends exactly at the cap", async () => {
    const fetchPage = mockFetcher(3000);
    const result = await fetchAllPages(fetchPage, 1000, 3000);
    expect(result.rows).toHaveLength(3000);
    expect(result.truncated).toBe(false);
  });

  it("handles empty history in one request", async () => {
    const fetchPage = mockFetcher(0);
    const result = await fetchAllPages(fetchPage, 1000, 20000);
    expect(result.rows).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("surfaces a page error instead of silently returning partial history as complete", async () => {
    let call = 0;
    const fetchPage = vi.fn(async (from: number, to: number) => {
      call += 1;
      if (call === 2) {
        return { data: null, error: { message: "boom" } };
      }
      return { data: Array.from({ length: to - from + 1 }, (_, i) => ({ id: from + i })), error: null };
    });
    const result = await fetchAllPages(fetchPage, 1000, 20000);
    expect(result.error).toBe("boom");
    expect(result.rows).toHaveLength(1000);
  });
});

function product(overrides: Partial<Product> = {}): Product {
  return {
    id: "p1", tenantId: "t1", storeId: "t1", name: "Milk", sku: "MILK",
    counterId: "general", category: "General", price: 1000, cost: 700,
    stock: 5, lowStockThreshold: 1, trackingModes: ["simple"],
    unitLabel: "pcs", color: "#0f766e", ...overrides
  } as Product;
}

describe("catalogFingerprint (polling unchanged-skip)", () => {
  it("is stable for identical catalogs", () => {
    expect(catalogFingerprint([product()])).toBe(catalogFingerprint([product()]));
  });
  it("changes when price or stock changes", () => {
    const base = catalogFingerprint([product()]);
    expect(catalogFingerprint([product({ price: 1100 })])).not.toBe(base);
    expect(catalogFingerprint([product({ stock: 4 })])).not.toBe(base);
    expect(catalogFingerprint([product(), product({ id: "p2" })])).not.toBe(base);
  });
});

describe("activity polling bounds (S4)", () => {
  it("caps rows and window well below the old 20k full-history poll", () => {
    expect(ACTIVITY_ROW_CAP).toBeLessThanOrEqual(5000);
    expect(ACTIVITY_WINDOW_DAYS).toBeGreaterThan(0);
  });
});
