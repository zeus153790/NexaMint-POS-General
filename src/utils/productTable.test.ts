import { describe, expect, it } from "vitest";
import { paginateProducts } from "./productTable";

describe("product table pagination", () => {
  const items = Array.from({ length: 5000 }, (_, index) => index);

  it("renders only one page of a 5,000-row catalog", () => {
    const page = paginateProducts(items, 1);
    expect(page.pageItems).toHaveLength(50);
    expect(page.pageCount).toBe(100);
    expect(page.from).toBe(1);
    expect(page.to).toBe(50);
  });

  it("clamps out-of-range pages", () => {
    expect(paginateProducts(items, 999).page).toBe(100);
    expect(paginateProducts(items, 0).page).toBe(1);
    expect(paginateProducts(items, 100).to).toBe(5000);
  });

  it("handles empty lists", () => {
    const page = paginateProducts([], 3);
    expect(page).toMatchObject({ page: 1, pageCount: 1, from: 0, to: 0, total: 0 });
    expect(page.pageItems).toEqual([]);
  });
});
