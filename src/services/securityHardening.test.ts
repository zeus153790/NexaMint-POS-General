import { describe, expect, it } from "vitest";
import type { POSTransaction, PrinterSettings } from "../types/pos";
import { parseLastReceipt, sanitizeLastReceiptTransaction } from "./lastReceipt";
import { buildReceiptHtml, encodeEscPos, stripEscPosControls } from "./receiptPrinter";
import { serializeCsv } from "../utils/productCsv";

const settings: PrinterSettings = {
  printerType: "browser",
  paperWidth: "80mm",
  receiptFooter: "Thank you"
};

function transaction(overrides: Partial<POSTransaction> = {}): POSTransaction {
  return {
    localId: "local-1",
    storeId: "store-1",
    storeName: "Test Shop",
    transactionNumber: "POS-1",
    cashierName: "Cashier 01",
    createdAt: "2026-12-23T03:00:00.000Z",
    items: [
      {
        lineId: "a",
        productId: "p-a",
        productName: "Rice",
        sku: "RICE",
        counterId: "food",
        unitPrice: 1000,
        quantity: 1
      }
    ],
    totals: { subtotal: 1000, discount: 0, tax: 0, roundingAdjustment: 0, total: 1000 },
    payments: [{ method: "cash", amount: 1000 }],
    syncStatus: "synced",
    ...overrides
  };
}

describe("security hardening (2026-12-23 audit)", () => {
  it("escapes the receipt <title> transaction number (M3 XSS)", () => {
    const html = buildReceiptHtml(
      transaction({ transactionNumber: "</title><script>alert(1)</script>" }),
      settings
    );
    expect(html).not.toContain("</title><script>");
    expect(html).toContain("&lt;/title&gt;");
  });

  it("strips ESC/POS control bytes from user text (M4 printer injection)", () => {
    expect(stripEscPosControls("Tea\x1bp\x00\x07")).toBe("Tea p  ");
    const bytes = encodeEscPos(
      transaction({
        items: [
          {
            lineId: "a",
            productId: "p-a",
            productName: "Tea\x1bp\x00drawer",
            sku: "TEA",
            counterId: "food",
            unitPrice: 1000,
            quantity: 1
          }
        ]
      }),
      settings
    );
    const text = new TextDecoder().decode(bytes);
    // The only ESC bytes left are the encoder's own init/align commands.
    const escCount = [...text].filter((ch) => ch === "\x1b").length;
    expect(text).not.toContain("\x1bp");
    expect(escCount).toBeLessThanOrEqual(4);
  });

  it("strips approval tokens and customer phone from the last receipt (M6)", () => {
    const sanitized = sanitizeLastReceiptTransaction(
      transaction({
        customerPhone: "09-123456789",
        discountApprovalToken: "secret-token",
        manualApprovalToken: "manual-token"
      })
    );
    expect(sanitized.customerPhone).toBeUndefined();
    expect(sanitized.discountApprovalToken).toBeUndefined();
    expect(sanitized.manualApprovalToken).toBeUndefined();
    expect(sanitized.transactionNumber).toBe("POS-1");
  });

  it("expires the last receipt after 24 hours (M6)", () => {
    const raw = JSON.stringify({
      transaction: transaction(),
      printerSettings: settings,
      savedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
    });
    expect(parseLastReceipt(raw, "store-1")).toBeNull();
  });

  it("CSV guard catches leading-whitespace formulas (L1)", () => {
    const csv = serializeCsv([["name"], [" =cmd|' /C calc'!A0"], ["+2+2"], ["normal"]]);
    expect(csv).toContain("' =cmd");
    expect(csv).toContain("'+2+2");
    expect(csv).toContain("normal");
  });
});
