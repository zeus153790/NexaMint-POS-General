import { describe, expect, it } from "vitest";
import {
  hasMoreProducts,
  nextProductGridLimit,
  PRODUCT_GRID_PAGE_SIZE,
  visibleProducts
} from "./productGridWindow";

describe("product grid window", () => {
  it("caps a large catalog at one page of tiles", () => {
    const catalog = Array.from({ length: 3000 }, (_, index) => index);
    const visible = visibleProducts(catalog, PRODUCT_GRID_PAGE_SIZE);
    expect(visible).toHaveLength(PRODUCT_GRID_PAGE_SIZE);
    expect(visible[0]).toBe(0);
    expect(visible[PRODUCT_GRID_PAGE_SIZE - 1]).toBe(PRODUCT_GRID_PAGE_SIZE - 1);
    expect(hasMoreProducts(catalog.length, PRODUCT_GRID_PAGE_SIZE)).toBe(true);
  });

  it("returns everything when the filtered list fits in one page", () => {
    const filtered = [1, 2, 3];
    expect(visibleProducts(filtered, PRODUCT_GRID_PAGE_SIZE)).toEqual([1, 2, 3]);
    expect(hasMoreProducts(filtered.length, PRODUCT_GRID_PAGE_SIZE)).toBe(false);
  });

  it("reveals one more page at a time and clamps at the catalog size", () => {
    expect(nextProductGridLimit(120, 3000)).toBe(240);
    expect(nextProductGridLimit(2940, 3000)).toBe(3000);
    expect(nextProductGridLimit(3000, 3000)).toBe(3000);
    expect(nextProductGridLimit(120, 50)).toBe(50);
  });

  it("handles empty results", () => {
    expect(visibleProducts([], PRODUCT_GRID_PAGE_SIZE)).toEqual([]);
    expect(hasMoreProducts(0, PRODUCT_GRID_PAGE_SIZE)).toBe(false);
  });
});
