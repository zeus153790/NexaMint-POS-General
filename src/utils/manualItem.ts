import type { CartItem } from "../types/pos";

/** Manual lines have no catalog product (productId "manual"). */
export function isManualLine(item: Pick<CartItem, "productId">): boolean {
  return item.productId === "manual";
}

export function manualCartTotal(cart: readonly CartItem[]): number {
  return cart
    .filter(isManualLine)
    .reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
}

export function cartHasManualItems(cart: readonly CartItem[]): boolean {
  return cart.some(isManualLine);
}
