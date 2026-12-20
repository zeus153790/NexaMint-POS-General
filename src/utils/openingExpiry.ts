import type { Product } from "../types/pos";

/**
 * Opening-stock expiry plan for product creation.
 *
 * When the owner enters an expiry date in the create-product form, the
 * opening stock must land as a dated FEFO lot (U3 stock_items), not in the
 * untracked pool. The create RPC has no lot concept, so the product is
 * created with zero stock and the opening quantity is then received through
 * receive_stock_batch with the expiry date. The receive movement id is the
 * product id itself: stable across queue retries, and receive_stock_batch
 * treats an all-existing batch as a no-op, so a retried sync can never
 * double the opening stock or duplicate the lot.
 */

export interface OpeningStockPlan {
  /** Stock value sent to create_product_with_opening_stock. */
  createStock: number;
  /** Lot receipt to run after creation, when an expiry date was entered. */
  receiveLine?: {
    movementId: string;
    productId: string;
    quantity: number;
    unitCost: number;
    expiryDate: string;
  };
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function isValidExpiryDate(value: string | undefined): value is string {
  if (!value || !DATE_PATTERN.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

export function planOpeningStock(
  product: Pick<Product, "id" | "stock" | "cost" | "openingExpiryDate">
): OpeningStockPlan {
  if (isValidExpiryDate(product.openingExpiryDate) && product.stock > 0) {
    return {
      createStock: 0,
      receiveLine: {
        movementId: product.id,
        productId: product.id,
        quantity: product.stock,
        unitCost: product.cost,
        expiryDate: product.openingExpiryDate
      }
    };
  }
  return { createStock: product.stock };
}
