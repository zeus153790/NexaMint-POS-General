import { describe, expect, it } from "vitest";
import type { POSTransaction, PrinterSettings } from "../types/pos";
import { parseLastReceipt } from "./lastReceipt";

const settings: PrinterSettings = {
  printerType: "browser",
  paperWidth: "80mm",
  receiptFooter: "Thank you"
};

function transaction(storeId = "store-1"): POSTransaction {
  return {
    localId: "local-1",
    storeId,
    storeName: "Test Shop",
    transactionNumber: "POS-1",
    cashierName: "Cashier 01",
    createdAt: "2026-12-20T03:00:00.000Z",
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
    syncStatus: "queued"
  };
}

describe("parseLastReceipt", () => {
  it("round-trips a saved receipt for the same store", () => {
    const raw = JSON.stringify({
      transaction: transaction(),
      printerSettings: settings,
      savedAt: "2026-12-20T03:00:01.000Z"
    });
    const parsed = parseLastReceipt(raw, "store-1");
    expect(parsed?.transaction.transactionNumber).toBe("POS-1");
    expect(parsed?.printerSettings.paperWidth).toBe("80mm");
  });

  it("refuses another shop's receipt (reprovisioned terminal)", () => {
    const raw = JSON.stringify({ transaction: transaction("store-2"), printerSettings: settings });
    expect(parseLastReceipt(raw, "store-1")).toBeNull();
  });

  it("returns null for missing or corrupt storage", () => {
    expect(parseLastReceipt(null, "store-1")).toBeNull();
    expect(parseLastReceipt("{not json", "store-1")).toBeNull();
    expect(parseLastReceipt(JSON.stringify({ transaction: {} }), "store-1")).toBeNull();
  });

  it("normalises unknown printer settings instead of trusting storage", () => {
    const raw = JSON.stringify({
      transaction: transaction(),
      printerSettings: { printerType: "carrier_pigeon", paperWidth: "A4", receiptFooter: 42 }
    });
    const parsed = parseLastReceipt(raw, "store-1");
    expect(parsed?.printerSettings).toEqual({
      printerType: "browser",
      paperWidth: "80mm",
      receiptFooter: ""
    });
  });
});
