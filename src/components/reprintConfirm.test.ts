import { describe, expect, it } from "vitest";

// No @types/node in this project; tests run in Node so this resolves.
// @ts-ignore -- node:fs types are not installed
import { readFileSync } from "node:fs";

/**
 * Regression guards for Zeus's 2026-12-20 reprint reports:
 * 1. The Reprint pill overlapped the cart Total row.
 * 2. Clicking Reprint printed immediately with no confirmation.
 */
const cartPanel = readFileSync(new URL("./CartPanel.tsx", import.meta.url), "utf8");
const offlinePanel = readFileSync(new URL("./OfflineSyncPanel.tsx", import.meta.url), "utf8");
const modal = readFileSync(new URL("./ReprintConfirmModal.tsx", import.meta.url), "utf8");
const globalCss = readFileSync(new URL("../styles/global.css", import.meta.url), "utf8");

describe("reprint requires confirmation", () => {
  it("cart reprint pill opens the confirm modal instead of printing", () => {
    expect(cartPanel).toContain("onClick={() => setReprintConfirmOpen(true)}");
    expect(cartPanel).not.toContain("onClick={() => void reprintLast()}");
    expect(cartPanel).toContain("<ReprintConfirmModal");
    expect(cartPanel).toContain("onConfirm={() => void reprintLast()}");
  });

  it("offline panel reprint also confirms first", () => {
    expect(offlinePanel).toContain("onClick={() => setPendingReprint(transaction)}");
    expect(offlinePanel).not.toContain("onClick={() => void reprint(transaction)}");
    expect(offlinePanel).toContain("<ReprintConfirmModal");
  });

  it("modal shows receipt number + total with Cancel and Reprint actions", () => {
    expect(modal).toContain("receiptNumber");
    expect(modal).toContain("formatMoney(total)");
    expect(modal).toContain('t("common.cancel")');
    expect(modal).toContain('t("sync.reprint")');
    expect(modal).toContain('event.key === "Escape"');
  });
});

describe("cart summary layout", () => {
  it("pins every cart block except the scrollable lines list", () => {
    const v8 = globalCss.slice(globalCss.indexOf("/* v8: cart summary"));
    expect(v8).toContain(".cart-panel > .cart-totals");
    expect(v8).toContain("flex: 0 0 auto");
    expect(v8).toContain(".cart-panel > .cart-lines");
    expect(v8).toContain("min-height: 72px");
    expect(v8).toContain(".cart-totals .reprint-last-button");
    expect(v8).toContain("position: static");
  });
});
