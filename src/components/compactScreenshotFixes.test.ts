import { describe, expect, it } from "vitest";

// No @types/node in this project; tests run in Node so this resolves.
// @ts-ignore -- node:fs types are not installed
import { readFileSync } from "node:fs";

/**
 * Regression guards for Zeus's 2026-12-21 live phone screenshots:
 * duplicate Scan + redundant Sell header box, Manual item overlap,
 * off-center payment confirm, and an unreadable mobile brand header.
 */
const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
const globalCss = readFileSync(new URL("../styles/global.css", import.meta.url), "utf8");
const finalLayer = globalCss.slice(globalCss.lastIndexOf("v9.1 — Zeus live screenshot fixes"));

describe("compact screenshot fixes", () => {
  it("removes the redundant Sell header box and its duplicate Scan", () => {
    expect(app).not.toContain("SellHeaderActions");
    expect(app).not.toContain("sell-header-actions");
    expect(app).toContain('{visibleView !== "pos" && (');
  });

  it("resets payment confirm margins so the sticky footer centers it", () => {
    expect(finalLayer).toContain(".payment-footer .complete-payment");
    expect(finalLayer).toContain("margin: 0;");
    expect(finalLayer).toContain("justify-content: center;");
    expect(finalLayer).toContain("padding-inline: 14px;");
  });

  it("stacks Manual item summary above its fields instead of the legacy grid", () => {
    expect(finalLayer).toContain("details.manual-sale.manual-sale-collapsed");
    expect(finalLayer).toContain("display: block;");
    expect(finalLayer).toContain(".manual-sale-collapsed > .manual-sale-fields");
    expect(finalLayer).toContain("grid-template-columns: minmax(0, 1fr) minmax(88px, 0.55fr) auto;");
  });

  it("keeps the full mobile brand visible in a two-row header", () => {
    expect(app).toContain('className="topbar-context"');
    expect(app).toContain('className="topbar-preferences"');
    expect(app).toContain('className="topbar-session"');
    expect(finalLayer).toContain('"brand session"');
    expect(finalLayer).toContain('"context preferences"');
    expect(finalLayer).toContain(".brand-copy strong");
    expect(finalLayer).toContain("max-width: none;");
  });
});
