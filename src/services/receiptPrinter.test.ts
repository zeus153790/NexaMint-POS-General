import { describe, expect, it } from "vitest";
import type { POSTransaction, PrinterSettings } from "../types/pos";
import { buildReceiptHtml, encodeEscPos } from "./receiptPrinter";

const settings: PrinterSettings = {
  printerType: "browser",
  paperWidth: "80mm",
  receiptFooter: "Thank you"
};

function splitTransaction(): POSTransaction {
  return {
    localId: "local-1",
    storeId: "store-1",
    storeName: "Test Shop",
    transactionNumber: "POS-1",
    cashierName: "Cashier 01",
    createdAt: "2026-12-19T18:00:00.000Z",
    items: [
      {
        lineId: "a",
        productId: "p-a",
        productName: "Rice",
        sku: "RICE",
        counterId: "food",
        unitPrice: 1000,
        quantity: 2
      }
    ],
    totals: { subtotal: 2000, discount: 0, tax: 0, roundingAdjustment: 0, total: 2000 },
    payments: [
      { method: "cash", amount: 1200, receivedAmount: 2000, changeAmount: 800 },
      { method: "kbzpay", amount: 800, reference: "REF123", paymentAccountLabel: "KBZPay shop" }
    ],
    syncStatus: "queued"
  };
}

describe("split-payment receipt", () => {
  it("browser receipt lists every payment with method, amount, received and change", () => {
    const html = buildReceiptHtml(splitTransaction(), settings);
    expect(html).toContain("Cash");
    expect(html).toContain("1,200");
    expect(html).toContain("Received");
    expect(html).toContain("2,000");
    expect(html).toContain("Change");
    expect(html).toContain("800");
    expect(html).toContain("KBZPay shop");
    expect(html).toContain("REF123");
  });

  it("ESC/POS receipt lists every payment with received and change", () => {
    const text = new TextDecoder().decode(encodeEscPos(splitTransaction(), settings));
    expect(text).toContain("Cash 1200");
    expect(text).toContain("Received 2000");
    expect(text).toContain("Change 800");
    expect(text).toContain("KBZPay shop · REF123 800");
    expect(text).toContain("TOTAL 2000");
  });

  it("shows the whole-kyat rounding adjustment when present", () => {
    const transaction = splitTransaction();
    transaction.totals = { subtotal: 2000.4, discount: 0, tax: 0, roundingAdjustment: -0.4, total: 2000 };
    const html = buildReceiptHtml(transaction, settings);
    expect(html).toContain("Rounding");
    expect(html).toContain("-0.40");
    const text = new TextDecoder().decode(encodeEscPos(transaction, settings));
    expect(text).toContain("Rounding -0.4");
  });

  it("prints Yangon time on the receipt", () => {
    // 18:00 UTC = 00:30 next day in Asia/Yangon.
    const html = buildReceiptHtml(splitTransaction(), settings);
    expect(html).toContain("20 Dec 2026");
    expect(html).toContain("00:30");
  });
  it("marks reprints as REPRINT COPY in both renderers, originals unmarked", () => {
    expect(buildReceiptHtml(splitTransaction(), settings)).not.toContain("REPRINT");
    expect(buildReceiptHtml(splitTransaction(), settings, { reprint: true })).toContain("REPRINT COPY");
    const text = new TextDecoder().decode(encodeEscPos(splitTransaction(), settings, { reprint: true }));
    expect(text).toContain("*** REPRINT COPY ***");
    const original = new TextDecoder().decode(encodeEscPos(splitTransaction(), settings));
    expect(original).not.toContain("REPRINT");
  });
});
