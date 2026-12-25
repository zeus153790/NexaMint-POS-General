import { describe, expect, it } from "vitest";
// @ts-ignore -- node:fs types are not installed
import { readFileSync } from "node:fs";

/** Zeus 2026-12-25: Sell header area too crowded on phone + laptop. */
const grid = readFileSync(new URL("./ProductGrid.tsx", import.meta.url), "utf8");
const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../styles/global.css", import.meta.url), "utf8");
const layer = css.slice(css.lastIndexOf("Sell declutter (2026-12-25"));

describe("sell declutter", () => {
  it("removes the FREQUENT strip and shortcut hint row, keeps shortcuts", () => {
    expect(grid).not.toContain("frequent-strip");
    expect(grid).not.toContain("shortcut-hints");
    expect(grid).not.toContain("search-shortcut-hint");
  });
  it("keeps scan, price check, manual gate and type-code in one subrow", () => {
    expect(grid).toContain("sell-subrow");
    expect(grid).toContain("toolbar-scan-button");
    expect(grid).toContain("price-check-toggle");
    expect(grid).toContain("manual-sale-collapsed");
    expect(grid).toContain("code-entry");
    expect(grid).toContain("approveTerminalManualItem");
  });
  it("groups secondary header controls behind the sliders menu", () => {
    expect(layer).toContain(".topbar-menu-button { display: inline-flex; }");
    expect(layer).toContain(".topbar.utility-open .topbar-preferences");
    expect(app).toContain("topbar-menu-button");
    expect(app).not.toContain("status-pill-synced");
  });
});
