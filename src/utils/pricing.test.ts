import { describe, expect, it } from "vitest";
import type { CartItem, Product } from "../types/pos";
import {
  hasPack,
  lineBaseQuantity,
  planAllowsModule,
  repriceCart,
  resolveUnitPrice,
  subscriptionAllowsOpen
} from "./pricing";

const product: Product = {
  id: "p1",
  name: "Tea",
  sku: "TEA",
  counterId: "c1",
  category: "General",
  price: 1000,
  wholesalePrice: 800,
  packLabel: "Carton",
  packSize: 24,
  packPrice: 18000,
  cost: 600,
  stock: 100,
  lowStockThreshold: 5,
  trackingModes: ["variant"],
  color: "#000",
  variants: [
    { id: "v1", label: "Large", sku: "TEA-L", priceDelta: 200, price: 1500, wholesalePrice: 1200, stock: 10 },
    { id: "v2", label: "Small", sku: "TEA-S", priceDelta: -100, stock: 10 }
  ]
};

describe("price resolution", () => {
  it("variant absolute price wins over price + delta", () => {
    expect(resolveUnitPrice({ product, variant: product.variants![0], tier: "retail" })).toBe(1500);
    expect(resolveUnitPrice({ product, variant: product.variants![1], tier: "retail" })).toBe(900);
    expect(resolveUnitPrice({ product, tier: "retail" })).toBe(1000);
  });

  it("wholesale tier uses variant then product wholesale price", () => {
    expect(resolveUnitPrice({ product, variant: product.variants![0], tier: "wholesale" })).toBe(1200);
    expect(resolveUnitPrice({ product, variant: product.variants![1], tier: "wholesale" })).toBe(800);
    expect(resolveUnitPrice({ product, tier: "wholesale" })).toBe(800);
  });

  it("customer override beats every tier price", () => {
    expect(resolveUnitPrice({ product, tier: "wholesale", customerOverride: 750 })).toBe(750);
    expect(resolveUnitPrice({ product, tier: "retail", customerOverride: 750 })).toBe(750);
  });

  it("pack detection and base quantity conversion", () => {
    expect(hasPack(product)).toBe(true);
    expect(hasPack({ ...product, packSize: 1 })).toBe(false);
    expect(lineBaseQuantity({ quantity: 2, unitType: "pack", packSize: 24 })).toBe(48);
    expect(lineBaseQuantity({ quantity: 3 })).toBe(3);
  });

  it("reprices base lines but not pack/manual lines", () => {
    const cart: CartItem[] = [
      { lineId: "a", productId: "p1", productName: "Tea", sku: "TEA", counterId: "c1", unitPrice: 1000, quantity: 1 },
      {
        lineId: "b", productId: "p1", productName: "Tea", sku: "TEA", counterId: "c1",
        unitPrice: 18000, quantity: 1, unitType: "pack", packSize: 24
      },
      { lineId: "m", productId: "manual", productName: "Misc", sku: "MANUAL", counterId: "c1", unitPrice: 500, quantity: 1 }
    ];
    const repriced = repriceCart(cart, [product], "wholesale");
    expect(repriced.map((line) => line.unitPrice)).toEqual([800, 18000, 500]);
    const overridden = repriceCart(cart, [product], "retail", new Map([["p1", 750]]));
    expect(overridden[0].unitPrice).toBe(750);
  });
});

describe("plan gating and subscription", () => {
  it("gates modules by plan", () => {
    expect(planAllowsModule("starter", "khaata")).toBe(false);
    expect(planAllowsModule("growth", "khaata")).toBe(true);
    expect(planAllowsModule("growth", "wholesale")).toBe(false);
    expect(planAllowsModule("pro", "wholesale")).toBe(true);
    expect(planAllowsModule("enterprise", "multi_branch")).toBe(true);
  });

  it("suspended shops cannot open; grace period still sells", () => {
    const now = new Date("2026-12-20T00:00:00Z");
    expect(subscriptionAllowsOpen({ subscriptionStatus: "suspended" }, now)).toBe(false);
    expect(
      subscriptionAllowsOpen(
        { subscriptionStatus: "grace", currentPeriodEnd: "2026-12-18T00:00:00Z", graceDays: 7 },
        now
      )
    ).toBe(true);
    expect(
      subscriptionAllowsOpen(
        { subscriptionStatus: "past_due", currentPeriodEnd: "2026-12-01T00:00:00Z", graceDays: 7 },
        now
      )
    ).toBe(false);
    expect(subscriptionAllowsOpen({}, now)).toBe(true);
  });
});
