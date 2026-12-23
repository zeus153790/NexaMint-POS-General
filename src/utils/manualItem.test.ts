import { describe, expect, it } from "vitest";
import type { CartItem } from "../types/pos";
import { cartHasManualItems, manualCartTotal } from "./manualItem";

const line = (productId: string, unitPrice: number, quantity: number): CartItem => ({
  lineId: `${productId}-${unitPrice}`,
  productId,
  productName: productId,
  sku: productId,
  counterId: "all",
  unitPrice,
  quantity
});

describe("manual item totals", () => {
  it("sums only manual lines", () => {
    const cart = [line("manual", 3000, 1), line("p1", 1000, 2), line("manual", 500, 2)];
    expect(manualCartTotal(cart)).toBe(4000);
    expect(cartHasManualItems(cart)).toBe(true);
    expect(cartHasManualItems([line("p1", 1000, 1)])).toBe(false);
    expect(manualCartTotal([])).toBe(0);
  });
});
