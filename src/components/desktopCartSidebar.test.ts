import { describe, expect, it } from "vitest";

// No @types/node in this project; tests run in Node so this resolves.
// @ts-ignore -- node:fs types are not installed
import { readFileSync } from "node:fs";

/**
 * Regression guards for Zeus's 2026-12-21 desktop screenshots:
 * Glass sidebar was a huge flat dark slab, cart lines took ~115px
 * each, and Classic sidebar (legacy fixed 248px width inside a
 * 218px grid column) overlapped the workspace.
 */
const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
const cartPanel = readFileSync(new URL("./CartPanel.tsx", import.meta.url), "utf8");
const strings = readFileSync(new URL("../i18n/strings.ts", import.meta.url), "utf8");
const globalCss = readFileSync(new URL("../styles/global.css", import.meta.url), "utf8");
const v11 = globalCss.slice(globalCss.lastIndexOf("v11 — Zeus desktop screenshots"));

describe("desktop sidebar + compact cart (v11)", () => {
  it("sidebar is an inset rail with a bottom-pinned footer", () => {
    expect(app).toContain('className="side-footer"');
    expect(app).toContain("side-footer-dot");
    expect(v11).toContain("grid-template-columns: 206px minmax(0, 1fr);");
    expect(v11).toContain("margin: 10px 0 10px 10px;");
    expect(v11).toContain("border-radius: 20px;");
    expect(v11).toContain("margin-top: auto;");
  });

  it("classic sidebar width no longer overflows its grid column", () => {
    // The overlap root cause was .side-nav{width:248px} in a 218px
    // column; v11 pins width:auto for both themes on desktop.
    expect(v11).toMatch(/\.side-nav \{\s+width: auto;/);
    expect(v11).toContain('html[data-theme="classic"] body .side-nav');
    expect(v11).toContain('html[data-theme="glass"] body .side-nav');
  });

  it("owner grouped nav scrolls while the footer stays pinned", () => {
    expect(v11).toContain("overflow-y: auto;");
    expect(v11).toContain("flex: 1 1 auto;");
    expect(v11).toContain(".side-footer {");
    expect(v11).toContain("flex: 0 0 auto;");
  });

  it("cart line is one compact row with unit price in the copy", () => {
    expect(cartPanel).toContain("formatMoney(item.unitPrice)");
    expect(v11).toContain('grid-template-areas: "copy stepper total remove";');
    expect(v11).toContain("-webkit-line-clamp: 2;");
    expect(v11).toContain("overflow-x: hidden;");
  });

  it("discount is one row and chip rows never wrap", () => {
    expect(v11).toContain("grid-template-columns: auto minmax(0, 1fr);");
    expect(v11).toMatch(/\.counter-tabs \{[^}]*flex-wrap: nowrap;/);
    expect(strings).toContain('"sell.scanOrTypeCode": "Type code"');
  });

  it("hold and reprint are right-sized, not grey slabs", () => {
    expect(v11).toContain(".cart-hold-button {");
    expect(v11).toContain("border: 1.5px solid rgba(11, 110, 99, 0.45);");
    expect(v11).toContain(".reprint-last-button {");
    expect(v11).toContain("text-overflow: ellipsis;");
  });
});
