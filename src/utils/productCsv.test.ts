import { describe, expect, it } from "vitest";
import type { Counter, Product } from "../types/pos";
import {
  MAX_IMPORT_ROWS,
  parseCsv,
  planPriceUpdate,
  planProductImport,
  productCsvTemplate,
  productsToCsv
} from "./productCsv";

const counters: Counter[] = [
  { id: "general", name: "General", accent: "#0f766e" },
  { id: "drinks", name: "Drinks", accent: "#2563eb" }
];

function product(overrides: Partial<Product> = {}): Product {
  return {
    id: "p-1",
    name: "Existing Cola",
    sku: "COLA-1",
    barcode: "8851959132017",
    counterId: "drinks",
    category: "Drinks",
    price: 1500,
    cost: 1100,
    stock: 10,
    lowStockThreshold: 5,
    trackingModes: ["simple"],
    color: "#0f766e",
    ...overrides
  };
}

const header = "name,name_mm,sku,barcode,price,cost,stock,category";

describe("parseCsv", () => {
  it("parses quoted fields with commas, quotes, and embedded newlines", () => {
    const parsed = parseCsv('name,note\r\n"Coke, 330ml","say ""hi""\nstill note"\r\nTea,plain');
    expect(parsed.error).toBeUndefined();
    expect(parsed.rows).toEqual([
      ["name", "note"],
      ["Coke, 330ml", 'say "hi"\nstill note'],
      ["Tea", "plain"]
    ]);
  });

  it("handles BOM, LF-only, CR-only, and a trailing newline", () => {
    expect(parseCsv("\uFEFFa,b\n1,2\n").rows).toEqual([
      ["a", "b"],
      ["1", "2"]
    ]);
    expect(parseCsv("a,b\r1,2\r").rows).toEqual([
      ["a", "b"],
      ["1", "2"]
    ]);
  });

  it("detects semicolon and tab delimiters from the header", () => {
    expect(parseCsv("name;price\nTea;500").rows).toEqual([
      ["name", "price"],
      ["Tea", "500"]
    ]);
    expect(parseCsv("name\tprice\nTea\t500").delimiter).toBe("\t");
  });

  it("reports an unterminated quote instead of guessing", () => {
    const parsed = parseCsv('name,price\n"Tea,500');
    expect(parsed.error).toMatch(/unterminated/);
    expect(parsed.rows).toEqual([]);
  });
});

describe("productsToCsv", () => {
  it("exports header, Burmese names with BOM, and escapes quotes/commas", () => {
    const csv = productsToCsv(
      [product({ name: 'Cola "Zero", 330ml', nameMm: "ကိုကာကိုလာ", qrCode: "QR-9", shelfCode: "A1", unitLabel: "can" })],
      counters
    );
    expect(csv.startsWith("\uFEFF")).toBe(true);
    const parsed = parseCsv(csv);
    expect(parsed.rows[0]).toContain("name_mm");
    expect(parsed.rows[1][0]).toBe('Cola "Zero", 330ml');
    expect(parsed.rows[1][1]).toBe("ကိုကာကိုလာ");
    expect(parsed.rows[1]).toContain("QR-9");
    expect(parsed.rows[1]).toContain("Drinks"); // counter name, not id
  });

  it("neutralizes spreadsheet formulas and the importer restores them", () => {
    const csv = productsToCsv([product({ name: "=2+5", sku: "F-1", barcode: undefined })], counters);
    expect(csv).toContain("'=2+5");
    const plan = planProductImport(csv, [], counters, "general");
    expect(plan.rows[0].status).toBe("ready");
    expect(plan.rows[0].input?.name).toBe("=2+5");
  });

  it("round-trips an exported catalog into an empty shop", () => {
    const original = product({ nameMm: "ကိုလာ", shelfCode: "A1", unitLabel: "can", lowStockThreshold: 12 });
    const plan = planProductImport(productsToCsv([original], counters), [], counters, "general");
    expect(plan.readyCount).toBe(1);
    expect(plan.rows[0].input).toMatchObject({
      name: original.name,
      nameMm: "ကိုလာ",
      sku: original.sku,
      barcode: original.barcode,
      price: 1500,
      cost: 1100,
      stock: 10,
      category: "Drinks",
      counterId: "drinks",
      lowStockThreshold: 12,
      unitLabel: "can",
      shelfCode: "A1"
    });
  });

  it("template parses as two ready rows", () => {
    const plan = planProductImport(productCsvTemplate("General"), [], counters, "general");
    expect(plan.fileError).toBeUndefined();
    expect(plan.readyCount).toBe(2);
  });
});

describe("planProductImport validation", () => {
  it("accepts a minimal valid file and applies defaults", () => {
    const plan = planProductImport(`${header}\nTea,,TEA-1,,500,,,`, [], counters, "drinks");
    expect(plan.readyCount).toBe(1);
    expect(plan.rows[0].input).toMatchObject({
      name: "Tea",
      sku: "TEA-1",
      price: 500,
      cost: 0,
      stock: 0,
      category: "General",
      counterId: "drinks",
      lowStockThreshold: 5,
      unitLabel: "pcs",
      trackingModes: ["simple"]
    });
  });

  it("maps header aliases case-insensitively and warns on unknown columns", () => {
    const plan = planProductImport(
      "Product Name,Item Code,Selling Price,Qty,Supplier\nTea,TEA-1,500,20,Acme",
      [],
      counters,
      "general"
    );
    expect(plan.readyCount).toBe(1);
    expect(plan.rows[0].input).toMatchObject({ sku: "TEA-1", price: 500, stock: 20 });
    expect(plan.fileWarnings.join(" ")).toMatch(/Supplier/);
  });

  it("rejects a file without name/price columns or with no rows", () => {
    expect(planProductImport("sku,barcode\nA,1", [], counters, "general").fileError).toMatch(/name, price/);
    expect(planProductImport("", [], counters, "general").fileError).toMatch(/empty/);
    expect(planProductImport(header, [], counters, "general").fileError).toMatch(/no product rows/);
  });

  it("flags per-row errors without blocking valid rows", () => {
    const csv = [
      header,
      ",,NO-NAME,,500,0,1,Drinks",
      "No Price,,NP-1,,,0,1,Drinks",
      "Bad Price,,BP-1,,abc,0,1,Drinks",
      "Negative,,NG-1,,-100,0,1,Drinks",
      "Negative Stock,,NS-1,,100,0,-3,Drinks",
      "No Code,,,,100,0,1,Drinks",
      "Good,,GD-1,,100,50,2,Drinks"
    ].join("\n");
    const plan = planProductImport(csv, [], counters, "general");
    expect(plan.errorCount).toBe(6);
    expect(plan.readyCount).toBe(1);
    expect(plan.rows[0].errors.join(" ")).toMatch(/Name is required/);
    expect(plan.rows[2].errors.join(" ")).toMatch(/not a number/);
    expect(plan.rows[3].errors.join(" ")).toMatch(/negative/);
    expect(plan.rows[5].errors.join(" ")).toMatch(/SKU or barcode/);
    expect(plan.rows[6].rowNumber).toBe(8);
  });

  it("parses Myanmar numerals, thousands separators, and Ks suffixes", () => {
    const csv = `${header}\nTea,,TEA-1,,"၁,၅၀၀",900 Ks,၂၄,Drinks`;
    const plan = planProductImport(csv, [], counters, "general");
    expect(plan.readyCount).toBe(1);
    expect(plan.rows[0].input).toMatchObject({ price: 1500, cost: 900, stock: 24 });
  });

  it("warns on zero price, cost above price, and unknown counter", () => {
    const csv = [
      "name,sku,price,cost,counter",
      "Free,F-1,0,0,General",
      "Loss,L-1,100,150,Nowhere"
    ].join("\n");
    const plan = planProductImport(csv, [], counters, "drinks");
    expect(plan.readyCount).toBe(2);
    expect(plan.rows[0].warnings.join(" ")).toMatch(/free/);
    expect(plan.rows[1].warnings.join(" ")).toMatch(/higher than the selling price/);
    expect(plan.rows[1].warnings.join(" ")).toMatch(/Counter "Nowhere" does not exist/);
    expect(plan.rows[1].input?.counterId).toBe("drinks");
  });

  it("derives SKU from barcode with a warning when SKU is blank", () => {
    const plan = planProductImport(`${header}\nTea,,,8850000000001,500,0,1,Drinks`, [], counters, "general");
    expect(plan.rows[0].status).toBe("ready");
    expect(plan.rows[0].input?.sku).toBe("8850000000001");
    expect(plan.rows[0].warnings.join(" ")).toMatch(/barcode will be used as the SKU/);
  });

  it("skips blank rows and enforces the row cap", () => {
    const withBlanks = planProductImport(`${header}\nTea,,T-1,,100,0,1,X\n\n\nCoffee,,C-1,,200,0,1,X\n`, [], counters, "general");
    expect(withBlanks.readyCount).toBe(2);
    expect(withBlanks.blankRowsSkipped).toBe(2);

    const many = [header, ...Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `P${i},,SKU-${i},,100,0,1,X`)].join("\n");
    const plan = planProductImport(many, [], counters, "general");
    expect(plan.fileError).toMatch(/at most 5,000 rows/);
    expect(plan.rows).toEqual([]);
  });
});

describe("planProductImport duplicates", () => {
  it("skips rows matching an existing SKU, barcode, QR, or variant code", () => {
    const existing = [
      product(),
      product({
        id: "p-2",
        name: "Variant Cola",
        sku: "COLA-2",
        barcode: undefined,
        qrCode: "QR-EXISTING",
        variants: [{ id: "v-1", label: "Large", sku: "COLA-2L", barcode: "8850000000002", priceDelta: 0, stock: 1 }]
      })
    ];
    const csv = [
      header,
      "Same Sku,,cola-1,,100,0,1,X",
      "Same Barcode,,NEW-1,8851959132017,100,0,1,X",
      "Same Variant Barcode,,NEW-2,8850000000002,100,0,1,X",
      "Fresh,,NEW-3,8850000000003,100,0,1,X"
    ].join("\n");
    const plan = planProductImport(csv, existing, counters, "general");
    expect(plan.duplicateCount).toBe(3);
    expect(plan.readyCount).toBe(1);
    expect(plan.rows[0].duplicateReason).toMatch(/Existing Cola/);
    expect(plan.rows[2].duplicateReason).toMatch(/Variant Cola/);
  });

  it("matches UPC-A against its EAN-13 leading-zero form", () => {
    const existing = [product({ barcode: "012345678905" })];
    const csv = `${header}\nTea,,TEA-1,0012345678905,100,0,1,X`;
    const plan = planProductImport(csv, existing, counters, "general");
    expect(plan.rows[0].status).toBe("duplicate");
  });

  it("first valid occurrence in the file wins; later copies are duplicates", () => {
    const csv = [
      header,
      "Broken,,DUP-1,8850000000009,not-a-price,0,1,X",
      "Good,,DUP-1,8850000000009,100,0,1,X",
      "Copy,,DUP-2,8850000000009,100,0,1,X"
    ].join("\n");
    const plan = planProductImport(csv, [], counters, "general");
    expect(plan.rows.map((row) => row.status)).toEqual(["error", "ready", "duplicate"]);
    expect(plan.rows[2].duplicateReason).toMatch(/row 3/);
  });
});

describe("planPriceUpdate", () => {
  const catalog = [product(), product({ id: "p-2", name: "Oil", sku: "OIL-1", barcode: "8850000000001", price: 6500, cost: 5400 })];

  it("previews price/cost diffs and ignores stock", () => {
    const plan = planPriceUpdate(
      `${header}\nExisting Cola,,COLA-1,,1800,1200,999,Drinks\nOil,,OIL-1,,6500,5400,0,Grocery`,
      catalog
    );
    expect(plan.changedCount).toBe(1);
    expect(plan.unchangedCount).toBe(1);
    expect(plan.rows[0]).toMatchObject({ status: "changed", oldPrice: 1500, newPrice: 1800, oldCost: 1100, newCost: 1200 });
    expect(plan.fileWarnings.join(" ")).toContain("stock column is ignored");
  });

  it("last duplicate row wins and earlier is flagged", () => {
    const plan = planPriceUpdate(
      "sku,price\nCOLA-1,1600\n8851959132017,1700",
      catalog
    );
    // Second row matches by barcode-as-sku candidate.
    expect(plan.duplicateCount).toBe(1);
    expect(plan.rows[1]).toMatchObject({ status: "changed", newPrice: 1700 });
    expect(plan.rows[0].warnings.join(" ")).toContain("last row wins");
  });

  it("reports unmatched and invalid rows without creating", () => {
    const plan = planPriceUpdate("sku,price\nNOPE-1,100\nCOLA-1,abc\n,100", catalog);
    expect(plan.unmatchedCount).toBe(1);
    expect(plan.errorCount).toBe(2);
    expect(plan.changedCount).toBe(0);
  });

  it("requires price plus a match code column", () => {
    expect(planPriceUpdate("name,price\nCola,100", catalog).fileError).toContain("sku, barcode, or qr_code");
  });
});
