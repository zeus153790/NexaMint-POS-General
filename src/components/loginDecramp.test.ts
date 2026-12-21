import { describe, expect, it } from "vitest";

// @ts-ignore -- node:fs types are not installed
import { readFileSync } from "node:fs";

/**
 * Regression guards for Zeus's 2026-12-21 screenshots: login squeezed
 * into two columns with the password field invisible, and the Sell
 * top area too compact/cramped to look at.
 */
const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
const lock = readFileSync(new URL("./LockScreen.tsx", import.meta.url), "utf8");
const globalCss = readFileSync(new URL("../styles/global.css", import.meta.url), "utf8");
const layer = globalCss.slice(globalCss.lastIndexOf("v9.3 — Login rebuild"));

describe("login rebuild + Sell de-cramp", () => {
  it("login is one calm column with full-width fields", () => {
    expect(lock).toContain('className="lock-head"');
    expect(lock).toContain('className="lock-owner-section"');
    expect(layer).toContain("flex-direction: column;");
    expect(layer).toContain("width: min(440px, 100%);");
    expect(layer).toContain(".lock-panel > *");
  });

  it("password field is visible with a show/hide toggle", () => {
    expect(lock).toContain("lock-password-toggle");
    expect(lock).toContain('placeholder={t("lock.passwordPlaceholder")}');
    expect(lock).toContain('autoComplete="current-password"');
  });

  it("phone header is one row; secondary controls behind the menu", () => {
    expect(app).toContain("topbar-menu-button");
    expect(app).toContain("utility-open");
    expect(layer).toContain("--ux-header-h: 66px;");
    expect(layer).toContain(".topbar.utility-open .topbar-preferences");
  });

  it("Sell column has breathing rhythm", () => {
    expect(layer).toContain(".product-grid-shell { gap: 14px; }");
    expect(layer).toContain("margin-bottom: 14px;");
    expect(layer).toContain(".counter-tabs button { min-height: 46px;");
  });
});
