/** Product table pagination (U1): render one page, never 5,000 rows. */
export const PRODUCT_TABLE_PAGE_SIZE = 50;

export interface ProductPage<T> {
  pageItems: T[];
  page: number;
  pageCount: number;
  /** 1-based first row shown; 0 when empty. */
  from: number;
  /** 1-based last row shown; 0 when empty. */
  to: number;
  total: number;
}

export function paginateProducts<T>(items: readonly T[], requestedPage: number, pageSize = PRODUCT_TABLE_PAGE_SIZE): ProductPage<T> {
  const total = items.length;
  const size = Math.max(1, Math.floor(pageSize) || PRODUCT_TABLE_PAGE_SIZE);
  const pageCount = Math.max(1, Math.ceil(total / size));
  const page = Math.min(Math.max(1, Math.floor(requestedPage) || 1), pageCount);
  const start = (page - 1) * size;
  const pageItems = items.slice(start, start + size);
  return {
    pageItems,
    page,
    pageCount,
    from: total === 0 ? 0 : start + 1,
    to: start + pageItems.length,
    total
  };
}
