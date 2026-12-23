import type { Counter, CreateProductInput, Product } from "../types/pos";
import { normalizeScannedCode, scannedCodeCandidates } from "./scanner";

/**
 * Product CSV import/export.
 *
 * Import is deliberately create-only: a row whose SKU, barcode, or QR code
 * already exists (in the catalog, including variants, or earlier in the same
 * file) is reported as a duplicate and skipped, never updated. Product edits
 * exclude stock so quantity changes stay auditable, and silently overwriting
 * prices from a possibly stale spreadsheet is exactly the failure a shop
 * cannot afford. Owners edit existing products in the product list and change
 * stock in the Stock workspace.
 */

export const PRODUCT_CSV_COLUMNS = [
  "name",
  "name_mm",
  "sku",
  "barcode",
  "qr_code",
  "price",
  "cost",
  "stock",
  "category",
  "counter",
  "low_stock_threshold",
  "unit_label",
  "shelf_code"
] as const;

export type ProductCsvColumn = (typeof PRODUCT_CSV_COLUMNS)[number];

/** Hard cap so a runaway spreadsheet cannot freeze the terminal. */
export const MAX_IMPORT_ROWS = 5000;

const COLUMN_ALIASES: Record<string, ProductCsvColumn> = {
  name: "name",
  product_name: "name",
  name_mm: "name_mm",
  namemm: "name_mm",
  myanmar_name: "name_mm",
  burmese_name: "name_mm",
  sku: "sku",
  item_code: "sku",
  code: "sku",
  barcode: "barcode",
  bar_code: "barcode",
  ean: "barcode",
  upc: "barcode",
  qr_code: "qr_code",
  qrcode: "qr_code",
  qr: "qr_code",
  price: "price",
  selling_price: "price",
  sale_price: "price",
  retail_price: "price",
  cost: "cost",
  unit_cost: "cost",
  purchase_price: "cost",
  buying_price: "cost",
  stock: "stock",
  quantity: "stock",
  qty: "stock",
  opening_stock: "stock",
  category: "category",
  counter: "counter",
  department: "counter",
  low_stock_threshold: "low_stock_threshold",
  low_stock_alert: "low_stock_threshold",
  reorder_level: "low_stock_threshold",
  unit_label: "unit_label",
  unit: "unit_label",
  shelf_code: "shelf_code",
  shelf: "shelf_code",
  bin: "shelf_code"
};

const REQUIRED_COLUMNS: ProductCsvColumn[] = ["name", "price"];

/* ------------------------------------------------------------------ */
/* Serialization                                                       */
/* ------------------------------------------------------------------ */

function csvCell(value: string | number): string {
  // Same formula-injection guard as the report exports: a leading =, +, -,
  // @, tab, or CR would make Excel evaluate the cell. The importer strips
  // the protective apostrophe back off, so our own files round-trip.
  const safe = typeof value === "string" && /^\s*[=+\-@\t\r|]/.test(value) ? `'${value}` : String(value);
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function serializeCsv(rows: Array<Array<string | number>>): string {
  // BOM so Excel detects UTF-8 and Burmese names open correctly.
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

export function productsToCsv(products: Product[], counters: Counter[]): string {
  const counterName = new Map(counters.map((counter) => [counter.id, counter.name]));
  const rows: Array<Array<string | number>> = [[...PRODUCT_CSV_COLUMNS]];
  for (const product of products) {
    rows.push([
      product.name,
      product.nameMm ?? "",
      product.sku,
      product.barcode ?? "",
      product.qrCode ?? "",
      product.price,
      product.cost,
      product.stock,
      product.category,
      counterName.get(product.counterId) ?? "",
      product.lowStockThreshold,
      product.unitLabel ?? "pcs",
      product.shelfCode ?? ""
    ]);
  }
  return serializeCsv(rows);
}

export function productCsvTemplate(counterName?: string): string {
  return serializeCsv([
    [...PRODUCT_CSV_COLUMNS],
    ["Coca-Cola 330ml", "ကိုကာကိုလာ ၃၃၀ မီလီ", "COKE-330", "8851959132017", "", 1500, 1100, 48, "Drinks", counterName ?? "", 12, "can", "A1"],
    ["Cooking Oil 1L", "စားအုန်းဆီ ၁ လီတာ", "OIL-1L", "8850000000001", "", 6500, 5400, 24, "Grocery", counterName ?? "", 6, "bottle", "B2"]
  ]);
}

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

export interface ParsedCsv {
  rows: string[][];
  delimiter: string;
  error?: string;
}

function detectDelimiter(text: string): string {
  // Excel in some locales saves semicolon- or tab-delimited files. Sniff the
  // header line (outside quotes) and use whichever separator dominates.
  const firstLineEnd = text.search(/[\r\n]/);
  const header = firstLineEnd === -1 ? text : text.slice(0, firstLineEnd);
  const counts = new Map<string, number>([
    [",", 0],
    [";", 0],
    ["\t", 0]
  ]);
  let inQuotes = false;
  for (const char of header) {
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && counts.has(char)) {
      counts.set(char, (counts.get(char) ?? 0) + 1);
    }
  }
  let best = ",";
  for (const [delimiter, count] of counts) {
    if (count > (counts.get(best) ?? 0)) {
      best = delimiter;
    }
  }
  return best;
}

/** Small RFC 4180 parser: quoted fields, embedded commas/newlines/quotes, CRLF, BOM. */
export function parseCsv(text: string): ParsedCsv {
  const source = text.replace(/^\uFEFF/, "");
  const delimiter = detectDelimiter(source);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;

  const endField = () => {
    row.push(field);
    field = "";
    fieldStarted = false;
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
  };

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && !fieldStarted && field === "") {
      inQuotes = true;
      fieldStarted = true;
    } else if (char === delimiter) {
      endField();
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && source[index + 1] === "\n") {
        index += 1;
      }
      endRow();
    } else {
      field += char;
      fieldStarted = true;
    }
  }

  if (inQuotes) {
    return { rows: [], delimiter, error: "The file has an unterminated quoted field. Check for a missing closing quote and try again." };
  }
  if (field !== "" || row.length > 0) {
    endRow();
  }
  return { rows, delimiter };
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

export type ImportRowStatus = "ready" | "duplicate" | "error";

export interface ProductImportRow {
  /** 1-based line number in the file, counting the header as row 1. */
  rowNumber: number;
  status: ImportRowStatus;
  /** Present when the row validated; ready rows are safe to create. */
  input?: CreateProductInput;
  /** Display fields for the preview table, present even for bad rows. */
  name: string;
  sku: string;
  barcode: string;
  priceText: string;
  stockText: string;
  errors: string[];
  warnings: string[];
  /** Why a duplicate row will be skipped. */
  duplicateReason?: string;
}

export interface ProductImportPlan {
  rows: ProductImportRow[];
  /** File-level problem (bad header, too many rows); no rows are usable. */
  fileError?: string;
  fileWarnings: string[];
  blankRowsSkipped: number;
  readyCount: number;
  duplicateCount: number;
  errorCount: number;
}

const MYANMAR_DIGITS = "၀၁၂၃၄၅၆၇၈၉";

function parseAmount(raw: string): number | undefined {
  // Accept what shop spreadsheets actually contain: Myanmar numerals,
  // thousands separators, spaces, and a trailing Ks/MMK.
  const normalized = raw
    .trim()
    .replace(/[၀-၉]/g, (digit) => String(MYANMAR_DIGITS.indexOf(digit)))
    .replace(/[\s,]/g, "")
    .replace(/(ks|mmk|ကျပ်)$/i, "");
  if (!normalized || !/^-?\d*(\.\d+)?$/.test(normalized)) {
    return undefined;
  }
  const value = Number(normalized);
  return Number.isFinite(value) ? value : undefined;
}

function cleanCell(raw: string | undefined): string {
  // Undo the exporter's formula-injection apostrophe.
  return (raw ?? "").trim().replace(/^'(?=[=+\-@])/, "");
}

function codeCandidates(...codes: Array<string | undefined>): string[] {
  return Array.from(new Set(codes.flatMap((code) => (code ? scannedCodeCandidates(code) : []))));
}

export function planProductImport(
  text: string,
  existingProducts: Product[],
  counters: Counter[],
  defaultCounterId: string
): ProductImportPlan {
  const empty: ProductImportPlan = {
    rows: [],
    fileWarnings: [],
    blankRowsSkipped: 0,
    readyCount: 0,
    duplicateCount: 0,
    errorCount: 0
  };

  const parsed = parseCsv(text);
  if (parsed.error) {
    return { ...empty, fileError: parsed.error };
  }

  const [headerRow, ...dataRows] = parsed.rows;
  if (!headerRow || headerRow.every((cell) => !cell.trim())) {
    return { ...empty, fileError: "The file is empty. Download the template, fill it in, and import that file." };
  }

  const columnIndex = new Map<ProductCsvColumn, number>();
  const unknownColumns: string[] = [];
  headerRow.forEach((header, index) => {
    const key = header.trim().toLowerCase().replace(/[\s-]+/g, "_");
    const column = COLUMN_ALIASES[key];
    if (!column) {
      if (key) {
        unknownColumns.push(header.trim());
      }
    } else if (!columnIndex.has(column)) {
      columnIndex.set(column, index);
    }
  });

  const missing = REQUIRED_COLUMNS.filter((column) => !columnIndex.has(column));
  if (missing.length) {
    return {
      ...empty,
      fileError: `Missing required column${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}. The first row must be a header — download the template to see the expected columns.`
    };
  }

  const nonBlankRows = dataRows.filter((row) => row.some((cell) => cell.trim() !== ""));
  if (nonBlankRows.length > MAX_IMPORT_ROWS) {
    return {
      ...empty,
      fileError: `This file has ${nonBlankRows.length.toLocaleString()} product rows. Import at most ${MAX_IMPORT_ROWS.toLocaleString()} rows at a time — split the file and import each part.`
    };
  }
  if (!nonBlankRows.length) {
    return { ...empty, fileError: "The file has a header but no product rows." };
  }

  const fileWarnings: string[] = [];
  if (unknownColumns.length) {
    fileWarnings.push(`Ignored unknown column${unknownColumns.length > 1 ? "s" : ""}: ${unknownColumns.join(", ")}.`);
  }
  if (parsed.delimiter !== ",") {
    fileWarnings.push(`Detected a ${parsed.delimiter === "\t" ? "tab" : "semicolon"}-delimited file and read it accordingly.`);
  }

  // Every code already in the catalog, mapped to the product that owns it.
  // Cross-matched exactly like the create form: SKU, barcode, QR, and variant
  // codes all share one namespace, including UPC-A/EAN-13 leading-zero forms.
  const existingCodes = new Map<string, string>();
  for (const product of existingProducts) {
    const codes = [product.sku, product.barcode, product.qrCode, ...(product.variants ?? []).flatMap((v) => [v.sku, v.barcode])];
    for (const candidate of codeCandidates(...codes)) {
      if (!existingCodes.has(candidate)) {
        existingCodes.set(candidate, product.name);
      }
    }
  }
  const counterByName = new Map(counters.map((counter) => [counter.name.trim().toLowerCase(), counter.id]));
  const claimedInFile = new Map<string, number>();

  const cell = (row: string[], column: ProductCsvColumn) => {
    const index = columnIndex.get(column);
    return index === undefined ? "" : cleanCell(row[index]);
  };

  const rows: ProductImportRow[] = [];
  let blankRowsSkipped = 0;

  dataRows.forEach((rawRow, dataIndex) => {
    const rowNumber = dataIndex + 2;
    if (rawRow.every((value) => value.trim() === "")) {
      blankRowsSkipped += 1;
      return;
    }

    const errors: string[] = [];
    const warnings: string[] = [];
    const name = cell(rawRow, "name");
    const nameMm = cell(rawRow, "name_mm");
    let sku = normalizeScannedCode(cell(rawRow, "sku"));
    const barcode = normalizeScannedCode(cell(rawRow, "barcode"));
    const qrCode = normalizeScannedCode(cell(rawRow, "qr_code"));
    const priceText = cell(rawRow, "price");
    const costText = cell(rawRow, "cost");
    const stockText = cell(rawRow, "stock");
    const thresholdText = cell(rawRow, "low_stock_threshold");
    const category = cell(rawRow, "category") || "General";
    const counterName = cell(rawRow, "counter");
    const unitLabel = cell(rawRow, "unit_label") || "pcs";
    const shelfCode = cell(rawRow, "shelf_code");

    if (!name) {
      errors.push("Name is required.");
    } else if (name.length > 200) {
      errors.push("Name is longer than 200 characters.");
    }
    if (nameMm.length > 160) {
      errors.push("Myanmar name is longer than 160 characters.");
    }
    if (!sku && barcode) {
      sku = barcode;
      warnings.push("No SKU — the barcode will be used as the SKU.");
    }
    if (!sku) {
      errors.push("SKU or barcode is required.");
    }
    for (const [label, code] of [["SKU", sku], ["Barcode", barcode], ["QR code", qrCode]] as const) {
      if (code.length > 64) {
        errors.push(`${label} is longer than 64 characters.`);
      }
    }
    if (category.length > 80) {
      errors.push("Category is longer than 80 characters.");
    }
    if (unitLabel.length > 24) {
      errors.push("Unit is longer than 24 characters.");
    }
    if (shelfCode.length > 40) {
      errors.push("Shelf code is longer than 40 characters.");
    }

    const price = priceText ? parseAmount(priceText) : undefined;
    if (price === undefined) {
      errors.push(priceText ? `Price "${priceText}" is not a number.` : "Price is required.");
    } else if (price < 0) {
      errors.push("Price cannot be negative.");
    } else if (price === 0) {
      warnings.push("Price is 0 — this product will sell for free.");
    }

    const cost = costText ? parseAmount(costText) : 0;
    if (cost === undefined) {
      errors.push(`Cost "${costText}" is not a number.`);
    } else if (cost < 0) {
      errors.push("Cost cannot be negative.");
    } else if (price !== undefined && price > 0 && cost > price) {
      warnings.push("Cost is higher than the selling price.");
    }

    const stock = stockText ? parseAmount(stockText) : 0;
    if (stock === undefined) {
      errors.push(`Stock "${stockText}" is not a number.`);
    } else if (stock < 0) {
      errors.push("Stock cannot be negative.");
    }

    const lowStockThreshold = thresholdText ? parseAmount(thresholdText) : 5;
    if (lowStockThreshold === undefined) {
      errors.push(`Low stock threshold "${thresholdText}" is not a number.`);
    } else if (lowStockThreshold < 0) {
      errors.push("Low stock threshold cannot be negative.");
    }

    let counterId = defaultCounterId;
    if (counterName) {
      const matched = counterByName.get(counterName.toLowerCase());
      if (matched) {
        counterId = matched;
      } else {
        warnings.push(`Counter "${counterName}" does not exist — the selected counter will be used.`);
      }
    }

    const base: ProductImportRow = {
      rowNumber,
      status: "error",
      name,
      sku,
      barcode: barcode || qrCode,
      priceText,
      stockText,
      errors,
      warnings
    };
    if (errors.length || price === undefined || cost === undefined || stock === undefined || lowStockThreshold === undefined) {
      rows.push(base);
      return;
    }

    const input: CreateProductInput = {
      name,
      nameMm: nameMm || undefined,
      sku,
      barcode: barcode || undefined,
      qrCode: qrCode || undefined,
      counterId,
      category,
      price,
      cost,
      stock,
      lowStockThreshold,
      trackingModes: ["simple"],
      unitLabel,
      shelfCode: shelfCode || undefined
    };

    // Only valid rows claim codes, so a broken first occurrence does not
    // block a corrected later row with the same barcode.
    const candidates = codeCandidates(sku, barcode, qrCode);
    const existingOwner = candidates.map((candidate) => existingCodes.get(candidate)).find(Boolean);
    if (existingOwner) {
      rows.push({
        ...base,
        status: "duplicate",
        input,
        duplicateReason: `Already in the catalog as "${existingOwner}". Skipped — existing products are never overwritten by import.`
      });
      return;
    }
    const earlierRow = candidates.map((candidate) => claimedInFile.get(candidate)).find((value) => value !== undefined);
    if (earlierRow !== undefined) {
      rows.push({
        ...base,
        status: "duplicate",
        input,
        duplicateReason: `Same SKU/barcode as row ${earlierRow} in this file. Skipped.`
      });
      return;
    }
    for (const candidate of candidates) {
      claimedInFile.set(candidate, rowNumber);
    }
    rows.push({ ...base, status: "ready", input });
  });

  return {
    rows,
    fileWarnings,
    blankRowsSkipped,
    readyCount: rows.filter((row) => row.status === "ready").length,
    duplicateCount: rows.filter((row) => row.status === "duplicate").length,
    errorCount: rows.filter((row) => row.status === "error").length
  };
}

/* ------------------------------------------------------------------ */
/* Price-update mode (U3)                                              */
/* ------------------------------------------------------------------ */

/**
 * Bulk repricing from the same spreadsheet shape as export. Rows match an
 * existing product by SKU, barcode, or QR code; only price (and cost when
 * the column is present and filled) change — stock and every other field
 * are excluded by construction. Duplicate rows for one product: the last
 * row wins and earlier rows are flagged, so the preview shows exactly
 * what will be applied. Unmatched and invalid rows are reported, never
 * created.
 */
export type PriceUpdateRowStatus = "changed" | "unchanged" | "duplicate" | "unmatched" | "error";

export interface PriceUpdateRow {
  rowNumber: number;
  status: PriceUpdateRowStatus;
  product?: Product;
  name: string;
  code: string;
  oldPrice?: number;
  newPrice?: number;
  oldCost?: number;
  newCost?: number;
  errors: string[];
  warnings: string[];
}

export interface PriceUpdatePlan {
  rows: PriceUpdateRow[];
  fileError?: string;
  fileWarnings: string[];
  changedCount: number;
  unchangedCount: number;
  duplicateCount: number;
  unmatchedCount: number;
  errorCount: number;
}

export function planPriceUpdate(text: string, existingProducts: Product[]): PriceUpdatePlan {
  const empty: PriceUpdatePlan = {
    rows: [], fileWarnings: [], changedCount: 0, unchangedCount: 0,
    duplicateCount: 0, unmatchedCount: 0, errorCount: 0
  };
  const parsed = parseCsv(text);
  if (parsed.error) return { ...empty, fileError: parsed.error };
  const [headerRow, ...dataRows] = parsed.rows;
  if (!headerRow || headerRow.every((cell) => !cell.trim())) {
    return { ...empty, fileError: "The file is empty. Export the catalog, edit prices, and import that file." };
  }
  const columnIndex = new Map<ProductCsvColumn, number>();
  headerRow.forEach((header, index) => {
    const key = header.trim().toLowerCase().replace(/[\s-]+/g, "_");
    const column = COLUMN_ALIASES[key];
    if (column && !columnIndex.has(column)) columnIndex.set(column, index);
  });
  if (!columnIndex.has("price") || !(columnIndex.has("sku") || columnIndex.has("barcode") || columnIndex.has("qr_code"))) {
    return { ...empty, fileError: "Price update needs a price column and a sku, barcode, or qr_code column to match products." };
  }
  const nonBlankRows = dataRows.filter((row) => row.some((cell) => cell.trim() !== ""));
  if (nonBlankRows.length > MAX_IMPORT_ROWS) {
    return { ...empty, fileError: `This file has ${nonBlankRows.length.toLocaleString()} rows. Update at most ${MAX_IMPORT_ROWS.toLocaleString()} rows at a time.` };
  }
  if (!nonBlankRows.length) return { ...empty, fileError: "The file has a header but no product rows." };

  const fileWarnings: string[] = [];
  if (columnIndex.has("stock")) {
    fileWarnings.push("The stock column is ignored in price-update mode — stock only changes in the Stock workspace.");
  }

  const productByCode = new Map<string, Product>();
  for (const product of existingProducts) {
    for (const candidate of codeCandidates(product.sku, product.barcode, product.qrCode)) {
      if (!productByCode.has(candidate)) productByCode.set(candidate, product);
    }
  }
  const cell = (row: string[], column: ProductCsvColumn) => {
    const index = columnIndex.get(column);
    return index === undefined ? "" : cleanCell(row[index]);
  };

  const rows: PriceUpdateRow[] = [];
  const lastRowByProductId = new Map<string, number>();
  dataRows.forEach((rawRow, dataIndex) => {
    const rowNumber = dataIndex + 2;
    if (rawRow.every((value) => value.trim() === "")) return;
    const errors: string[] = [];
    const warnings: string[] = [];
    const sku = normalizeScannedCode(cell(rawRow, "sku"));
    const barcode = normalizeScannedCode(cell(rawRow, "barcode"));
    const qrCode = normalizeScannedCode(cell(rawRow, "qr_code"));
    const code = sku || barcode || qrCode;
    const priceText = cell(rawRow, "price");
    const costText = cell(rawRow, "cost");
    const price = priceText ? parseAmount(priceText) : undefined;
    if (price === undefined) errors.push(priceText ? `Price "${priceText}" is not a number.` : "Price is required.");
    else if (price < 0) errors.push("Price cannot be negative.");
    else if (price === 0) warnings.push("Price is 0 — this product will sell for free.");
    const cost = costText ? parseAmount(costText) : undefined;
    if (costText && cost === undefined) errors.push(`Cost "${costText}" is not a number.`);
    else if (cost !== undefined && cost < 0) errors.push("Cost cannot be negative.");
    if (!code) errors.push("SKU, barcode, or QR code is required to match a product.");

    const product = code
      ? codeCandidates(sku, barcode, qrCode).map((candidate) => productByCode.get(candidate)).find(Boolean)
      : undefined;
    const base: PriceUpdateRow = {
      rowNumber, status: "error", product, name: product?.name ?? cell(rawRow, "name"),
      code, oldPrice: product?.price, newPrice: price, oldCost: product?.cost,
      newCost: cost, errors, warnings
    };
    if (errors.length || price === undefined) {
      rows.push(base);
      return;
    }
    if (!product) {
      rows.push({ ...base, status: "unmatched" });
      return;
    }
    const previousRowNumber = lastRowByProductId.get(product.id);
    if (previousRowNumber !== undefined) {
      const previous = rows.find((row) => row.rowNumber === previousRowNumber);
      if (previous) {
        previous.status = "duplicate";
        previous.warnings.push(`Replaced by row ${rowNumber} for the same product — the last row wins.`);
      }
    }
    lastRowByProductId.set(product.id, rowNumber);
    const changed = price !== product.price || (cost !== undefined && cost !== product.cost);
    rows.push({ ...base, status: changed ? "changed" : "unchanged" });
  });

  return {
    rows,
    fileWarnings,
    changedCount: rows.filter((row) => row.status === "changed").length,
    unchangedCount: rows.filter((row) => row.status === "unchanged").length,
    duplicateCount: rows.filter((row) => row.status === "duplicate").length,
    unmatchedCount: rows.filter((row) => row.status === "unmatched").length,
    errorCount: rows.filter((row) => row.status === "error").length
  };
}
