import { describe, expect, it } from "vitest";

// No @types/node in this project; tests run in Node so this resolves.
// @ts-ignore -- node:fs types are not installed
import { readFileSync } from "node:fs";

/**
 * Regression guards for Zeus's 2026-12-20 Products reports:
 * 1. Stat cards overflowed the right edge on desktop (money could not
 *    break inside a squeezed flex row).
 * 2. Pack fields cluttered the create-product form; expiry date was
 *    missing from it.
 */
const sources = import.meta.glob<string>("./ProductManager.tsx", {
  query: "?raw",
  import: "default",
  eager: true
});
const productManager = Object.values(sources)[0] ?? "";
// Vitest stubs CSS imports, so read the stylesheet from disk.
const globalCss = readFileSync(new URL("../styles/global.css", import.meta.url), "utf8");

describe("create product form fields", () => {
  it("shows pack fields only when editing, never when creating", () => {
    const editBlockStart = productManager.indexOf("{editingProduct && (");
    expect(editBlockStart).toBeGreaterThan(-1);
    for (const field of ["form.packLabel", "form.packSize", "form.packPrice", "form.packBarcode"]) {
      const jsxUse = productManager.indexOf(`value={${field}}`);
      expect(jsxUse).toBeGreaterThan(editBlockStart);
    }
  });

  it("keeps wholesale price in the create form", () => {
    const wholesale = productManager.indexOf("value={form.wholesalePrice}");
    const editBlockStart = productManager.indexOf("{editingProduct && (");
    expect(wholesale).toBeGreaterThan(-1);
    expect(wholesale).toBeLessThan(editBlockStart);
  });

  it("shows an expiry date field when creating and wires it to the lot plan", () => {
    expect(productManager).toContain("{!editingProduct && (");
    expect(productManager).toContain('type="date"');
    expect(productManager).toContain("openingExpiryDate: form.expiryDate || undefined");
    expect(productManager).toContain('t("products.expiryNeedsStock")');
  });

  it("shows the earliest lot expiry in the product list", () => {
    expect(productManager).toContain('t("products.expiryOn"');
  });
});

describe("products stat cards", () => {
  it("wraps cards instead of squeezing six into one row", () => {
    expect(globalCss).toContain(
      "grid-template-columns: repeat(auto-fit, minmax(min(100%, 168px), 1fr))"
    );
  });

  it("never truncates stat money with an ellipsis in the final cascade", () => {
    const start = globalCss.lastIndexOf("Products stat cards");
    const end = globalCss.indexOf("Liquid glass theme", start);
    const tail = globalCss.slice(start, end === -1 ? undefined : end);
    expect(tail).toContain(".manager-summary strong");
    expect(tail).toContain("overflow-wrap: anywhere");
    expect(tail).toContain("text-overflow: clip");
    expect(tail).not.toContain("text-overflow: ellipsis");
    expect(tail).not.toContain("word-break: keep-all;");
  });
});
