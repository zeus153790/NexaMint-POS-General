import type { CashShift, POSTransaction, PrinterSettings } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";
import { formatQuantity } from "../utils/cartMath";
import { qrSvg } from "../utils/qrCode";

export interface ReturnReceipt {
  storeName: string;
  managerName: string;
  transactionNumber: string;
  originalTransactionNumber: string;
  createdAt: string;
  refundMethod: string;
  refundAmount: number;
  merchandiseRefund?: number;
  refundTax?: number;
  reason: string;
  items: Array<{
    productName: string;
    sku?: string;
    quantity: number;
    unitPrice: number;
    restocked: boolean;
  }>;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    };
    return entities[character];
  });
}

/**
 * Receipt header lines under the shop name: branch, address, phone.
 * Address/phone come from the sale-time branch snapshot when the terminal
 * knew it, else from this terminal's receipt settings (cashier terminals
 * only learn the branch name from their session).
 */
function receiptHeaderLines(
  settings: PrinterSettings,
  branch?: { branchName?: string; branchAddress?: string; branchPhone?: string }
): string[] {
  const address = branch?.branchAddress?.trim() || settings.shopAddress?.trim();
  const phone = branch?.branchPhone?.trim() || settings.shopPhone?.trim();
  return [branch?.branchName?.trim(), address, phone ? `Tel: ${phone}` : undefined].filter(
    (line): line is string => Boolean(line)
  );
}

function receiptLogoHtml(settings: PrinterSettings): string {
  const logo = settings.logoText?.trim();
  return logo ? `<div class="logo">${escapeHtml(logo)}</div>` : "";
}

function receiptQrHtml(code: string): string {
  try {
    return `<section class="receipt-qr">${qrSvg(code, { margin: 2 })}<div class="meta">${escapeHtml(code)}</div></section>`;
  } catch {
    return `<div class="meta">${escapeHtml(code)}</div>`;
  }
}

const receiptQrCss = `.logo { font-size: 20px; font-weight: 800; text-align: center; letter-spacing: 1px; margin-bottom: 2px; }
      .receipt-qr { text-align: center; margin-top: 12px; }
      .receipt-qr svg { width: 132px; height: 132px; }`;

function receiptRows(transaction: POSTransaction) {
  return transaction.items
    .map((item) => {
      const label = item.variantLabel ? `${item.productName} (${item.variantLabel})` : item.productName;
      return `<tr><td>${escapeHtml(label)}</td><td>${formatQuantity(item.quantity)}</td><td>${formatMoney(item.unitPrice)}</td><td>${formatMoney(
        item.unitPrice * item.quantity
      )}</td></tr>`;
    })
    .join("");
}

function readablePaymentMethod(method: string) {
  const labels: Record<string, string> = {
    cash: "Cash",
    mmqr: "MMQR",
    kbzpay: "KBZPay",
    wavepay: "WavePay",
    aya_pay: "AYA Pay",
    cb_pay: "CB Pay",
    bank_transfer: "Bank transfer",
    credit: "Credit (khaata)",
    split: "Split payment"
  };
  return labels[method] ?? method;
}

function paymentLabel(payment: POSTransaction["payments"][number]) {
  return `${payment.paymentAccountLabel || readablePaymentMethod(payment.method)}${payment.reference ? ` · ${payment.reference}` : ""}`;
}

function receiptPaymentRows(transaction: POSTransaction) {
  // Split payments must list every tender, not just the first one.
  return transaction.payments
    .map((payment) => {
      const rows = [
        `<div><span>${escapeHtml(paymentLabel(payment))}</span><strong>${formatMoney(payment.amount)}</strong></div>`
      ];
      if (payment.receivedAmount !== undefined && payment.receivedAmount !== payment.amount) {
        rows.push(`<div><span>Received</span><strong>${formatMoney(payment.receivedAmount)}</strong></div>`);
      }
      if (payment.changeAmount) {
        rows.push(`<div><span>Change</span><strong>${formatMoney(payment.changeAmount)}</strong></div>`);
      }
      return rows.join("");
    })
    .join("");
}

export interface ReceiptPrintOptions {
  /** Marks the copy as a reprint so it cannot pass as the original. */
  reprint?: boolean;
}

export function buildReceiptHtml(
  transaction: POSTransaction,
  settings: PrinterSettings,
  options: ReceiptPrintOptions = {}
) {
  const width = settings.paperWidth === "80mm" ? "302px" : "220px";
  const roundingAdjustment = transaction.totals.roundingAdjustment ?? 0;

  return `<!doctype html>
<html>
  <head>
    <title>${escapeHtml(transaction.transactionNumber)}</title>
    <style>
      @page { size: ${settings.paperWidth} auto; margin: 0; }
      body { margin: 0; background: #fff; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #111827; }
      .receipt { width: ${width}; padding: 14px; }
      h1 { font-size: 16px; margin: 0 0 6px; text-align: center; }
      h2 { margin: 8px 0; color: #b91c1c; font-size: 14px; text-align: center; }
      .meta, .footer { font-size: 11px; text-align: center; color: #374151; }
      table { width: 100%; border-collapse: collapse; font-size: 11px; margin-top: 12px; }
      td { padding: 4px 0; border-bottom: 1px dashed #d1d5db; vertical-align: top; }
      td:nth-child(2), td:nth-child(3), td:nth-child(4) { text-align: right; }
      .totals { margin-top: 12px; font-size: 12px; }
      .totals div { display: flex; justify-content: space-between; padding: 3px 0; }
      .grand { font-size: 16px; font-weight: 800; border-top: 1px solid #111827; margin-top: 4px; padding-top: 6px; }
      ${receiptQrCss}
      @media print { .receipt { padding: 10px; } }
    </style>
  </head>
  <body>
    <main class="receipt">
      ${receiptLogoHtml(settings)}
      <h1>${escapeHtml(transaction.storeName)}</h1>
      ${receiptHeaderLines(settings, transaction).map((line) => `<div class="meta">${escapeHtml(line)}</div>`).join("")}
      <div class="meta">NexaMint POS</div>
      ${options.reprint ? "<h2>REPRINT COPY</h2>" : ""}
      <div class="meta">${escapeHtml(transaction.transactionNumber)}</div>
      <div class="meta">${formatDateTime(transaction.createdAt)} · ${escapeHtml(transaction.cashierName)}</div>
      ${transaction.customerName ? `<div class="meta">Customer: ${escapeHtml(transaction.customerName)}${transaction.customerPhone ? ` · ${escapeHtml(transaction.customerPhone)}` : ""}</div>` : ""}
      <table>
        <tbody>${receiptRows(transaction)}</tbody>
      </table>
      <section class="totals">
        <div><span>Subtotal</span><strong>${formatMoney(transaction.totals.subtotal)}</strong></div>
        <div><span>Discount</span><strong>${formatMoney(transaction.totals.discount)}</strong></div>
        <div><span>Tax</span><strong>${formatMoney(transaction.totals.tax)}</strong></div>
        ${roundingAdjustment ? `<div><span>Rounding</span><strong>${roundingAdjustment > 0 ? "+" : ""}${roundingAdjustment.toFixed(2)}</strong></div>` : ""}
        <div class="grand"><span>Total</span><strong>${formatMoney(transaction.totals.total)}</strong></div>
        ${receiptPaymentRows(transaction)}
      </section>
      ${receiptQrHtml(transaction.transactionNumber)}
      <p class="footer">${escapeHtml(settings.receiptFooter)}</p>
    </main>
  </body>
</html>`;
}

function returnReceiptRows(receipt: ReturnReceipt) {
  return receipt.items
    .map(
      (item) =>
        `<tr><td>${escapeHtml(item.productName)}${item.sku ? `<br><small>${escapeHtml(item.sku)}</small>` : ""}</td><td>${item.quantity}</td><td>${formatMoney(
          item.unitPrice * item.quantity
        )}</td></tr>`
    )
    .join("");
}

export function buildReturnReceiptHtml(receipt: ReturnReceipt, settings: PrinterSettings) {
  const width = settings.paperWidth === "80mm" ? "302px" : "220px";
  const refundMethod = readablePaymentMethod(receipt.refundMethod);

  return `<!doctype html>
<html>
  <head>
    <title>${escapeHtml(receipt.transactionNumber)}</title>
    <style>
      @page { size: ${settings.paperWidth} auto; margin: 0; }
      body { margin: 0; background: #fff; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #111827; }
      .receipt { width: ${width}; padding: 14px; }
      h1 { font-size: 16px; margin: 0 0 6px; text-align: center; }
      h2 { margin: 8px 0; color: #b91c1c; font-size: 14px; text-align: center; }
      .meta, .footer { font-size: 11px; text-align: center; color: #374151; }
      table { width: 100%; border-collapse: collapse; font-size: 11px; margin-top: 12px; }
      td { padding: 4px 0; border-bottom: 1px dashed #d1d5db; vertical-align: top; }
      td:nth-child(2), td:nth-child(3) { text-align: right; }
      small { color: #6b7280; }
      .totals { margin-top: 12px; font-size: 12px; }
      .totals div { display: flex; justify-content: space-between; padding: 3px 0; }
      .grand { font-size: 16px; font-weight: 800; border-top: 1px solid #111827; margin-top: 4px; padding-top: 6px; }
      ${receiptQrCss}
      @media print { .receipt { padding: 10px; } }
    </style>
  </head>
  <body>
    <main class="receipt">
      ${receiptLogoHtml(settings)}
      <h1>${escapeHtml(receipt.storeName)}</h1>
      ${receiptHeaderLines(settings).map((line) => `<div class="meta">${escapeHtml(line)}</div>`).join("")}
      <div class="meta">NexaMint POS</div>
      <h2>RETURN RECEIPT</h2>
      <div class="meta">${escapeHtml(receipt.transactionNumber)}</div>
      <div class="meta">Original: ${escapeHtml(receipt.originalTransactionNumber)}</div>
      <div class="meta">${formatDateTime(receipt.createdAt)} · ${escapeHtml(receipt.managerName)}</div>
      <table><tbody>${returnReceiptRows(receipt)}</tbody></table>
      <section class="totals">
        <div><span>Refund method</span><strong>${escapeHtml(refundMethod)}</strong></div>
        ${receipt.merchandiseRefund !== undefined ? `<div><span>Merchandise</span><strong>${formatMoney(receipt.merchandiseRefund)}</strong></div>` : ""}
        ${receipt.refundTax ? `<div><span>Tax refund</span><strong>${formatMoney(receipt.refundTax)}</strong></div>` : ""}
        <div class="grand"><span>Refunded</span><strong>${formatMoney(receipt.refundAmount)}</strong></div>
        <div><span>Reason</span><strong>${escapeHtml(receipt.reason)}</strong></div>
      </section>
      ${receiptQrHtml(receipt.originalTransactionNumber)}
      <p class="footer">${escapeHtml(settings.receiptFooter)}</p>
    </main>
  </body>
</html>`;
}

export function openBrowserReceiptWindow() {
  return window.open("", "_blank", "width=420,height=680");
}

export function printBrowserReceipt(
  transaction: POSTransaction,
  settings: PrinterSettings,
  preparedPrintWindow?: Window | null,
  options: ReceiptPrintOptions = {}
) {
  const printWindow = preparedPrintWindow ?? openBrowserReceiptWindow();
  if (!printWindow) {
    throw new Error("The browser blocked the print window.");
  }

  printWindow.document.open();
  printWindow.document.write(buildReceiptHtml(transaction, settings, options));
  printWindow.document.close();
  let printed = false;
  const print = () => {
    if (printed) {
      return;
    }
    printed = true;
    printWindow.focus();
    printWindow.print();
  };
  printWindow.addEventListener("load", print, { once: true });
  window.setTimeout(print, 300);
}

export function printBrowserReturnReceipt(
  receipt: ReturnReceipt,
  settings: PrinterSettings,
  preparedPrintWindow?: Window | null
) {
  const printWindow = preparedPrintWindow ?? openBrowserReceiptWindow();
  if (!printWindow) {
    throw new Error("The browser blocked the print window.");
  }

  printWindow.document.open();
  printWindow.document.write(buildReturnReceiptHtml(receipt, settings));
  printWindow.document.close();
  let printed = false;
  const print = () => {
    if (printed) {
      return;
    }
    printed = true;
    printWindow.focus();
    printWindow.print();
  };
  printWindow.addEventListener("load", print, { once: true });
  window.setTimeout(print, 300);
}

export function buildCashShiftSummaryHtml(shift: CashShift, storeName: string, settings: PrinterSettings) {
  const width = settings.paperWidth === "80mm" ? "302px" : "220px";
  const expectedCash = shift.expectedCash ?? shift.openingFloat;
  const countedCash = shift.countedCash ?? 0;
  const variance = shift.variance ?? countedCash - expectedCash;
  const varianceLabel = variance === 0 ? "Balanced" : variance > 0 ? "Over" : "Short";

  return `<!doctype html>
<html>
  <head>
    <title>Shift summary</title>
    <style>
      @page { size: ${settings.paperWidth} auto; margin: 0; }
      body { margin: 0; background: #fff; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #111827; }
      .receipt { width: ${width}; padding: 14px; }
      h1, h2 { text-align: center; margin: 0 0 6px; }
      h1 { font-size: 16px; }
      h2 { color: #0f766e; font-size: 13px; }
      .meta, .footer { color: #374151; font-size: 11px; text-align: center; }
      .totals { margin-top: 12px; font-size: 12px; }
      .totals div { display: flex; justify-content: space-between; gap: 10px; padding: 4px 0; }
      .grand { border-top: 1px solid #111827; font-size: 15px; font-weight: 800; margin-top: 4px; padding-top: 7px; }
      .note { margin-top: 10px; border-top: 1px dashed #d1d5db; padding-top: 8px; font-size: 11px; white-space: pre-wrap; }
      @media print { .receipt { padding: 10px; } }
    </style>
  </head>
  <body>
    <main class="receipt">
      ${receiptLogoHtml(settings)}
      <h1>${escapeHtml(storeName)}</h1>
      ${receiptHeaderLines(settings, { branchName: shift.branchName }).map((line) => `<div class="meta">${escapeHtml(line)}</div>`).join("")}
      <div class="meta">NexaMint POS</div>
      <h2>SHIFT CLOSE SUMMARY</h2>
      <div class="meta">${escapeHtml(shift.cashierName)}${shift.branchName ? ` · ${escapeHtml(shift.branchName)}` : ""}</div>
      <div class="meta">Opened ${formatDateTime(shift.openedAt)}</div>
      <div class="meta">Closed ${formatDateTime(shift.closedAt ?? new Date().toISOString())}</div>
      <section class="totals">
        <div><span>Opening float</span><strong>${formatMoney(shift.openingFloat)}</strong></div>
        <div><span>Expected cash</span><strong>${formatMoney(expectedCash)}</strong></div>
        <div><span>Counted cash</span><strong>${formatMoney(countedCash)}</strong></div>
        <div class="grand"><span>${varianceLabel}</span><strong>${formatMoney(Math.abs(variance))}</strong></div>
      </section>
      ${shift.note ? `<p class="note">${escapeHtml(shift.note)}</p>` : ""}
      <p class="footer">${escapeHtml(settings.receiptFooter)}</p>
    </main>
  </body>
</html>`;
}

export function printBrowserCashShiftSummary(
  shift: CashShift,
  storeName: string,
  settings: PrinterSettings
) {
  const printWindow = openBrowserReceiptWindow();
  if (!printWindow) {
    throw new Error("The browser blocked the print window.");
  }

  printWindow.document.open();
  printWindow.document.write(buildCashShiftSummaryHtml(shift, storeName, settings));
  printWindow.document.close();
  let printed = false;
  const print = () => {
    if (printed) {
      return;
    }
    printed = true;
    printWindow.focus();
    printWindow.print();
  };
  printWindow.addEventListener("load", print, { once: true });
  window.setTimeout(print, 300);
}

function escPosPaymentLines(transaction: POSTransaction) {
  return transaction.payments.flatMap((payment) => {
    const lines = [`${paymentLabel(payment).replace(/[\r\n]+/g, " ")} ${payment.amount}`];
    if (payment.receivedAmount !== undefined && payment.receivedAmount !== payment.amount) {
      lines.push(`Received ${payment.receivedAmount}`);
    }
    if (payment.changeAmount) {
      lines.push(`Change ${payment.changeAmount}`);
    }
    return lines;
  });
}

/**
 * ESC/POS QR Code commands (GS ( k): model 2, module size, error
 * correction level M, store data, print. The printer renders the QR
 * itself, so the transaction number stays scannable for returns even on
 * thermal paper. Printers without GS(k) support ignore the sequence and
 * the printed number above it remains the fallback.
 */
export function escPosQrBytes(code: string, moduleSize = 6): Uint8Array {
  const data = new TextEncoder().encode(code);
  const storeLength = data.length + 3;
  return new Uint8Array([
    0x1d, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00,
    0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, Math.max(1, Math.min(16, moduleSize)),
    0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31,
    0x1d, 0x28, 0x6b, storeLength & 0xff, (storeLength >> 8) & 0xff, 0x31, 0x50, 0x30,
    ...data,
    0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30
  ]);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/** Strip printer control bytes from user-authored text (security audit
 * M4): a product/manual-item name must never inject ESC/POS commands
 * (cut, cash-drawer kick) into a receipt. Only commands the encoder
 * itself emits may reach the printer. */
export function stripEscPosControls(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]/g, " ");
}

/** Sanitize receipt lines: encoder-emitted commands pass, all other
 * control bytes in user text are stripped (embedded newlines in item
 * lines are kept). */
function sanitizeEscPosLines(lines: string[]): string[] {
  const encoderCommands = new Set(["\x1b@", "\x1ba\x01", "\x1ba\x00"]);
  return lines.map((line) =>
    encoderCommands.has(line)
      ? line
      : line.split("\n").map(stripEscPosControls).join("\n")
  );
}

function escPosHeaderLines(
  storeName: string,
  settings: PrinterSettings,
  branch?: { branchName?: string; branchAddress?: string; branchPhone?: string }
): string[] {
  const clean = (line: string) => line.replace(/[\r\n]+/g, " ");
  return [
    ...(settings.logoText?.trim() ? [clean(settings.logoText.trim())] : []),
    storeName.toUpperCase(),
    ...receiptHeaderLines(settings, branch).map(clean),
    "NexaMint POS"
  ];
}

export function encodeEscPos(transaction: POSTransaction, settings: PrinterSettings, options: ReceiptPrintOptions = {}) {
  const lines = [
    "\x1b@",
    "\x1ba\x01",
    ...escPosHeaderLines(transaction.storeName, settings, transaction),
    ...(options.reprint ? ["*** REPRINT COPY ***"] : []),
    transaction.transactionNumber,
    formatDateTime(transaction.createdAt),
    ...(transaction.customerName
      ? [`Customer: ${transaction.customerName.replace(/[\r\n]+/g, " ")}${transaction.customerPhone ? ` · ${transaction.customerPhone.replace(/[\r\n]+/g, " ")}` : ""}`]
      : []),
    "\x1ba\x00",
    "------------------------------",
    ...transaction.items.map((item) => {
      const name = item.variantLabel ? `${item.productName} ${item.variantLabel}` : item.productName;
      return `${name}\n${formatQuantity(item.quantity)} x ${item.unitPrice} = ${item.unitPrice * item.quantity}`;
    }),
    "------------------------------",
    `Subtotal ${transaction.totals.subtotal}`,
    `Discount ${transaction.totals.discount}`,
    `Tax ${transaction.totals.tax}`,
    ...((transaction.totals.roundingAdjustment ?? 0)
      ? [`Rounding ${transaction.totals.roundingAdjustment}`]
      : []),
    `TOTAL ${transaction.totals.total}`,
    ...escPosPaymentLines(transaction),
    "",
    settings.receiptFooter
  ];

  const encoder = new TextEncoder();
  return concatBytes([
    encoder.encode(`${sanitizeEscPosLines(lines).join("\n")}\n\x1ba\x01`),
    escPosQrBytes(stripEscPosControls(transaction.transactionNumber), settings.paperWidth === "58mm" ? 5 : 6),
    encoder.encode(`\n${stripEscPosControls(transaction.transactionNumber)}\n\n\n\x1dV\x00`)
  ]);
}

function encodeEscPosReturn(receipt: ReturnReceipt, settings: PrinterSettings) {
  const lines = [
    "\x1b@",
    "\x1ba\x01",
    ...escPosHeaderLines(receipt.storeName, settings),
    "RETURN RECEIPT",
    receipt.transactionNumber,
    `Original ${receipt.originalTransactionNumber}`,
    formatDateTime(receipt.createdAt),
    "\x1ba\x00",
    "------------------------------",
    ...receipt.items.map((item) => `${item.productName}\n${formatQuantity(item.quantity)} x ${item.unitPrice} = ${item.unitPrice * item.quantity}`),
    "------------------------------",
    ...(receipt.merchandiseRefund !== undefined ? [`Merchandise ${receipt.merchandiseRefund}`] : []),
    ...(receipt.refundTax ? [`Tax refund ${receipt.refundTax}`] : []),
    `Refund ${receipt.refundAmount}`,
    `Method ${receipt.refundMethod}`,
    `Reason ${receipt.reason}`,
    "",
    settings.receiptFooter
  ];

  const encoder = new TextEncoder();
  return concatBytes([
    encoder.encode(`${sanitizeEscPosLines(lines).join("\n")}\n\x1ba\x01`),
    escPosQrBytes(stripEscPosControls(receipt.originalTransactionNumber), settings.paperWidth === "58mm" ? 5 : 6),
    encoder.encode(`\n${stripEscPosControls(receipt.originalTransactionNumber)}\n\n\n\x1dV\x00`)
  ]);
}

export async function requestEscPosSerialPort() {
  if (!navigator.serial) {
    throw new Error("WebSerial is not available in this browser.");
  }

  return navigator.serial.requestPort();
}

export async function printEscPosSerialReceipt(
  transaction: POSTransaction,
  settings: PrinterSettings,
  preparedPort?: SerialPort,
  options: ReceiptPrintOptions = {}
) {
  const port = preparedPort ?? await requestEscPosSerialPort();
  await port.open({ baudRate: 9600 });

  const writer = port.writable?.getWriter();
  if (!writer) {
    await port.close();
    throw new Error("Printer connection is not writable.");
  }

  try {
    await writer.write(encodeEscPos(transaction, settings, options));
  } finally {
    writer.releaseLock();
    await port.close();
  }
}

export async function printEscPosSerialReturnReceipt(
  receipt: ReturnReceipt,
  settings: PrinterSettings,
  preparedPort?: SerialPort
) {
  const port = preparedPort ?? await requestEscPosSerialPort();
  await port.open({ baudRate: 9600 });

  const writer = port.writable?.getWriter();
  if (!writer) {
    await port.close();
    throw new Error("Printer connection is not writable.");
  }

  try {
    await writer.write(encodeEscPosReturn(receipt, settings));
  } finally {
    writer.releaseLock();
    await port.close();
  }
}

/**
 * Print a sale receipt through whichever printer the terminal is set to.
 * Used by reprint entry points (last sale, offline queue history); the
 * checkout path keeps its gesture-preserving prepared window/port flow.
 * Call from a click handler so the browser print window / serial port
 * request keeps its user gesture. Throws on blocked window or printer
 * failure so the caller can offer a retry.
 */
export async function printReceipt(
  transaction: POSTransaction,
  settings: PrinterSettings,
  options: ReceiptPrintOptions = {}
) {
  if (settings.printerType === "escpos_serial") {
    await printEscPosSerialReceipt(transaction, settings, undefined, options);
    return;
  }
  printBrowserReceipt(transaction, settings, undefined, options);
}
