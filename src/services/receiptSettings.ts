import type { PrinterSettings } from "../types/pos";

const STORAGE_PREFIX = "nexamint-pos-receipt-settings:";

export const defaultPrinterSettings: PrinterSettings = {
  printerType: "browser",
  paperWidth: "80mm",
  receiptFooter: "Thank you. Please come again.",
  logoText: "",
  shopAddress: "",
  shopPhone: ""
};

function optionalText(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function storageKey(storeId: string) {
  return `${STORAGE_PREFIX}${storeId}`;
}

function isPrinterType(value: unknown): value is PrinterSettings["printerType"] {
  return value === "browser" || value === "escpos_serial";
}

function isPaperWidth(value: unknown): value is PrinterSettings["paperWidth"] {
  return value === "58mm" || value === "80mm";
}

/** Receipt settings intentionally stay on the current terminal, not in a shared account. */
export function getReceiptSettings(storeId?: string): PrinterSettings {
  if (!storeId || typeof window === "undefined" || typeof window.localStorage === "undefined") {
    return { ...defaultPrinterSettings };
  }

  try {
    const rawValue = window.localStorage.getItem(storageKey(storeId));
    if (!rawValue) {
      return { ...defaultPrinterSettings };
    }
    const saved = JSON.parse(rawValue) as Partial<PrinterSettings>;
    return {
      printerType: isPrinterType(saved.printerType) ? saved.printerType : defaultPrinterSettings.printerType,
      paperWidth: isPaperWidth(saved.paperWidth) ? saved.paperWidth : defaultPrinterSettings.paperWidth,
      receiptFooter:
        typeof saved.receiptFooter === "string" && saved.receiptFooter.trim()
          ? saved.receiptFooter.trim().slice(0, 180)
          : defaultPrinterSettings.receiptFooter,
      logoText: optionalText(saved.logoText, 60),
      shopAddress: optionalText(saved.shopAddress, 180),
      shopPhone: optionalText(saved.shopPhone, 40)
    };
  } catch {
    return { ...defaultPrinterSettings };
  }
}

export function saveReceiptSettings(storeId: string | undefined, settings: PrinterSettings) {
  if (!storeId || typeof window === "undefined" || typeof window.localStorage === "undefined") {
    return;
  }

  try {
    window.localStorage.setItem(storageKey(storeId), JSON.stringify(settings));
  } catch {
    // Printing continues with the current in-memory settings if browser storage is unavailable.
  }
}
