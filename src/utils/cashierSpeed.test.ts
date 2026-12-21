import { describe, expect, it } from "vitest";
import type { Product } from "../types/pos";
import { firstAddableMatch, rankProductMatches } from "./productSearch";
import {
  frequentStripProducts,
  parseFrequentCounts,
  recordFrequentAdd
} from "./frequentProducts";
import {
  discountAmountForPercent,
  formatQuantity,
  parsePercentInput,
  parseQuantityInput,
  quantityStep
} from "./cartMath";

function product(overrides: Partial<Product>): Product {
  return {
    id: "p1",
    name: "Item",
    sku: "SKU1",
    counterId: "general",
    category: "General",
    price: 1000,
    cost: 700,
    stock: 10,
    lowStockThreshold: 2,
    trackingModes: ["simple"],
    color: "#0f766e",
    ...overrides
  };
}

describe("search ranking for Enter-adds-first", () => {
  const products = [
    product({ id: "a", name: "Premium Rice 5kg", sku: "RICE5" }),
    product({ id: "b", name: "Rice Bran Oil", sku: "OIL1" }),
    product({ id: "c", name: "Cooking Oil", sku: "RICE", barcode: "8851234" }),
    product({ id: "d", name: "Rice Retired", sku: "RICE9", isActive: false }),
    product({ id: "e", name: "Rice Empty", sku: "RICE0", stock: 0 })
  ];

  it("exact SKU/barcode beats prefix beats substring; retired never matches", () => {
    expect(rankProductMatches(products, "rice").map((item) => item.id)).toEqual(["c", "a", "b", "e"]);
    expect(rankProductMatches(products, "8851234").map((item) => item.id)).toEqual(["c"]);
    expect(rankProductMatches(products, "retired")).toEqual([]);
  });

  it("Enter adds the best in-stock match and nothing for a blank search", () => {
    expect(firstAddableMatch(rankProductMatches(products, "rice empty"), "rice empty")?.id).toBeUndefined();
    expect(firstAddableMatch(rankProductMatches(products, "rice"), "rice")?.id).toBe("c");
    expect(firstAddableMatch(products, "  ")).toBeUndefined();
    expect(firstAddableMatch(rankProductMatches(products, "nope"), "nope")).toBeUndefined();
  });
});

describe("frequent products strip", () => {
  it("parses counts defensively and records adds", () => {
    expect(parseFrequentCounts(null)).toEqual({});
    expect(parseFrequentCounts("not json")).toEqual({});
    expect(parseFrequentCounts('{"a":3,"b":"x","c":-1}')).toEqual({ a: 3 });
    expect(recordFrequentAdd({ a: 1 }, "a")).toEqual({ a: 2 });
    expect(recordFrequentAdd({}, "b")).toEqual({ b: 1 });
  });

  it("shows only repeated, active, in-stock products, most frequent first", () => {
    const products = [
      product({ id: "a", name: "A" }),
      product({ id: "b", name: "B" }),
      product({ id: "c", name: "C", stock: 0 }),
      product({ id: "d", name: "D", isActive: false }),
      product({ id: "e", name: "E" })
    ];
    const counts = { a: 5, b: 9, c: 20, d: 20, e: 1 };
    expect(frequentStripProducts(products, counts).map((item) => item.id)).toEqual(["b", "a"]);
  });
});

describe("quantity entry and weighed goods", () => {
  it("parses decimal quantities and rejects typos", () => {
    expect(parseQuantityInput("0.35")).toBe(0.35);
    expect(parseQuantityInput("2")).toBe(2);
    expect(parseQuantityInput(" 1.500 ")).toBe(1.5);
    expect(parseQuantityInput("0")).toBe(0);
    expect(parseQuantityInput("1.2345")).toBeNull();
    expect(parseQuantityInput("-1")).toBeNull();
    expect(parseQuantityInput("1,5")).toBeNull();
    expect(parseQuantityInput("")).toBeNull();
    expect(parseQuantityInput("abc")).toBeNull();
  });

  it("uses fine stepper steps for weighed units and fractional lines", () => {
    expect(quantityStep("kg", 1)).toBe(0.1);
    expect(quantityStep("viss", 2)).toBe(0.1);
    expect(quantityStep("pcs", 0.5)).toBe(0.1);
    expect(quantityStep("pcs", 2)).toBe(1);
    expect(formatQuantity(0.30000000004)).toBe("0.3");
    expect(formatQuantity(2)).toBe("2");
  });
});

describe("discount percent", () => {
  it("converts percent to whole kyat, clamped to the subtotal", () => {
    expect(discountAmountForPercent(10000, 10)).toBe(1000);
    expect(discountAmountForPercent(9999, 10)).toBe(1000);
    expect(discountAmountForPercent(5000, 100)).toBe(5000);
    expect(discountAmountForPercent(5000, 150)).toBe(5000);
    expect(discountAmountForPercent(5000, 0)).toBe(0);
    expect(discountAmountForPercent(0, 10)).toBe(0);
  });

  it("parses percent input within 0-100", () => {
    expect(parsePercentInput("12.5")).toBe(12.5);
    expect(parsePercentInput("100")).toBe(100);
    expect(parsePercentInput("101")).toBeNull();
    expect(parsePercentInput("-5")).toBeNull();
    expect(parsePercentInput("")).toBeNull();
  });
});
