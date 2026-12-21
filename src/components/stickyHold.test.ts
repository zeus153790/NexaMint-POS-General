import { describe, expect, it } from "vitest";

// @ts-ignore -- node:fs types are not installed
import { readFileSync } from "node:fs";

/**
 * Regression guard for Zeus's 2026-12-21 clarification: with items
 * selected on Sell there must be a visible Hold button beside Pay on
 * the sticky cart bar — not only inside the cart sheet.
 */
const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
const strings = readFileSync(new URL("../i18n/strings.ts", import.meta.url), "utf8");
const globalCss = readFileSync(new URL("../styles/global.css", import.meta.url), "utf8");
const layer = globalCss.slice(globalCss.lastIndexOf("v9.5 — Hold beside Pay"));

describe("Hold on the Sell sticky cart bar", () => {
  it("renders Hold beside Pay only when the cart has items", () => {
    const bar = app.slice(app.indexOf("function StickyCartBar"), app.indexOf("function App()"));
    expect(bar).toContain("sticky-cart-hold");
    expect(bar).toContain("itemCount > 0 && onHoldOrder");
    expect(bar.indexOf("sticky-cart-hold")).toBeLessThan(bar.indexOf("sticky-cart-pay"));
  });

  it("wires the bar Hold to the same hold flow, gated by open_orders", () => {
    expect(app).toContain(
      'onHoldOrder={enabledModules.includes("open_orders") ? holdCurrentOrder : undefined}'
    );
  });

  it("has a short Hold label in English and Burmese", () => {
    expect(strings).toContain('"cart.holdShort": "Hold"');
    expect(strings).toContain('"cart.holdShort": "သိမ်းထား"');
  });

  it("centers Hold content and keeps a 44px+ target in both themes", () => {
    expect(layer).toContain(".sticky-cart-hold");
    expect(layer).toContain("justify-content: center;");
    expect(layer).toContain("min-height: 48px;");
  });
});
