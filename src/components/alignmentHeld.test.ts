import { describe, expect, it } from "vitest";

// @ts-ignore -- node:fs types are not installed
import { readFileSync } from "node:fs";

/**
 * Regression guards for Zeus's 2026-12-21 screenshot: header, product
 * Add and bottom-nav buttons out of center (Glass + Classic), and the
 * held-order option not discoverable.
 */
const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
const cart = readFileSync(new URL("./CartPanel.tsx", import.meta.url), "utf8");
const orders = readFileSync(new URL("./OpenOrdersPanel.tsx", import.meta.url), "utf8");
const globalCss = readFileSync(new URL("../styles/global.css", import.meta.url), "utf8");
const layer = globalCss.slice(globalCss.lastIndexOf("v9.4 — Center alignment"));

describe("center alignment + Held discoverability", () => {
  it("product Add is one centered icon+label group", () => {
    expect(layer).toContain(".product-add-cta");
    expect(layer).toContain("justify-content: center;");
    expect(layer).not.toContain("justify-content: space-between;");
  });

  it("bottom nav uses equal columns with badge on the Held icon", () => {
    expect(app).toContain('className="nav-icon-wrap"');
    expect(layer).toContain("grid-auto-columns: minmax(0, 1fr);");
    expect(layer).toContain("justify-items: center;");
    expect(layer).toContain(".nav-icon-wrap");
  });

  it("header icon buttons are identical centered squares", () => {
    expect(layer).toContain(".topbar .icon-toggle");
    expect(layer).toContain("place-items: center;");
    expect(layer).toContain("width: 40px;");
  });

  it("Hold order sits above Pay in the cart footer", () => {
    expect(cart).toContain("cart-hold-button");
    expect(cart.indexOf("cart-hold-button")).toBeLessThan(cart.indexOf("cart-pay-button"));
    expect(layer).toContain(".cart-hold-button");
  });

  it("Held empty state explains Hold order and links back to Sell", () => {
    expect(orders).toContain("open-orders-go-sell");
    expect(orders).toContain('t("orders.goSell")');
    expect(orders).toContain('t("orders.resume")');
  });
});
