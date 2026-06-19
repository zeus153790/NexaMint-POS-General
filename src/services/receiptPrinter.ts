import type { POSTransaction, PrinterSettings } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

function receiptRows(transaction: POSTransaction) {
  return transaction.items
    .map((item) => {
      const label = item.variantLabel ? `${item.productName} (${item.variantLabel})` : item.productName;
      return `<tr><td>${label}</td><td>${item.quantity}</td><td>${formatMoney(item.unitPrice)}</td><td>${formatMoney(
        item.unitPrice * item.quantity
      )}</td></tr>`;
    })
    .join("");
}

export function buildReceiptHtml(transaction: POSTransaction, settings: PrinterSettings) {
  const width = settings.paperWidth === "80mm" ? "302px" : "220px";

  return `<!doctype html>
<html>
  <head>
    <title>${transaction.transactionNumber}</title>
    <style>
      @page { size: ${settings.paperWidth} auto; margin: 0; }
      body { margin: 0; background: #fff; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #111827; }
      .receipt { width: ${width}; padding: 14px; }
      h1 { font-size: 16px; margin: 0 0 6px; text-align: center; }
      .meta, .footer { font-size: 11px; text-align: center; color: #374151; }
      table { width: 100%; border-collapse: collapse; font-size: 11px; margin-top: 12px; }
      td { padding: 4px 0; border-bottom: 1px dashed #d1d5db; vertical-align: top; }
      td:nth-child(2), td:nth-child(3), td:nth-child(4) { text-align: right; }
      .totals { margin-top: 12px; font-size: 12px; }
      .totals div { display: flex; justify-content: space-between; padding: 3px 0; }
      .grand { font-size: 16px; font-weight: 800; border-top: 1px solid #111827; margin-top: 4px; padding-top: 6px; }
      @media print { .receipt { padding: 10px; } }
    </style>
  </head>
  <body>
    <main class="receipt">
      <h1>${transaction.storeName}</h1>
      <div class="meta">NexaMint POS</div>
      <div class="meta">${transaction.transactionNumber}</div>
      <div class="meta">${formatDateTime(transaction.createdAt)} · ${transaction.cashierName}</div>
      <table>
        <tbody>${receiptRows(transaction)}</tbody>
      </table>
      <section class="totals">
        <div><span>Subtotal</span><strong>${formatMoney(transaction.totals.subtotal)}</strong></div>
        <div><span>Discount</span><strong>${formatMoney(transaction.totals.discount)}</strong></div>
        <div><span>Tax</span><strong>${formatMoney(transaction.totals.tax)}</strong></div>
        <div class="grand"><span>Total</span><strong>${formatMoney(transaction.totals.total)}</strong></div>
      </section>
      <p class="footer">${settings.receiptFooter}</p>
    </main>
  </body>
</html>`;
}

export function printBrowserReceipt(transaction: POSTransaction, settings: PrinterSettings) {
  const printWindow = window.open("", "_blank", "width=420,height=680");
  if (!printWindow) {
    throw new Error("The browser blocked the print window.");
  }

  printWindow.document.open();
  printWindow.document.write(buildReceiptHtml(transaction, settings));
  printWindow.document.close();
  printWindow.focus();
  printWindow.print();
}

function encodeEscPos(transaction: POSTransaction, settings: PrinterSettings) {
  const lines = [
    "\x1b@",
    "\x1ba\x01",
    transaction.storeName.toUpperCase(),
    "NexaMint POS",
    transaction.transactionNumber,
    formatDateTime(transaction.createdAt),
    "\x1ba\x00",
    "------------------------------",
    ...transaction.items.map((item) => {
      const name = item.variantLabel ? `${item.productName} ${item.variantLabel}` : item.productName;
      return `${name}\n${item.quantity} x ${item.unitPrice} = ${item.unitPrice * item.quantity}`;
    }),
    "------------------------------",
    `Subtotal ${transaction.totals.subtotal}`,
    `Discount ${transaction.totals.discount}`,
    `Tax ${transaction.totals.tax}`,
    `TOTAL ${transaction.totals.total}`,
    "",
    settings.receiptFooter,
    "\n\n\n",
    "\x1dV\x00"
  ];

  return new TextEncoder().encode(lines.join("\n"));
}

export async function printEscPosSerialReceipt(transaction: POSTransaction, settings: PrinterSettings) {
  if (!navigator.serial) {
    throw new Error("WebSerial is not available in this browser.");
  }

  const port = await navigator.serial.requestPort();
  await port.open({ baudRate: 9600 });

  const writer = port.writable?.getWriter();
  if (!writer) {
    await port.close();
    throw new Error("Printer connection is not writable.");
  }

  try {
    await writer.write(encodeEscPos(transaction, settings));
  } finally {
    writer.releaseLock();
    await port.close();
  }
}
