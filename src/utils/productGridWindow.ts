// Render cap for the product grid. A 3,000-SKU catalog rendered as 3,000
// tiles janks low-end tablets; the grid renders one page of tiles and reveals
// more on demand. Search/category filtering is unchanged — this only limits
// how many of the already-filtered products become DOM nodes.

export const PRODUCT_GRID_PAGE_SIZE = 120;

export function visibleProducts<T>(products: readonly T[], limit: number): T[] {
  if (limit >= products.length) {
    return products.slice();
  }
  return products.slice(0, Math.max(0, limit));
}

export function nextProductGridLimit(
  currentLimit: number,
  totalProducts: number,
  pageSize: number = PRODUCT_GRID_PAGE_SIZE
): number {
  return Math.min(totalProducts, Math.max(pageSize, currentLimit + pageSize));
}

export function hasMoreProducts(totalProducts: number, limit: number): boolean {
  return totalProducts > limit;
}
