// Keyboard shortcuts for a keyboard/scanner till.
//
// Design constraints:
// - A hardware barcode scanner "types" the barcode as rapid keystrokes
//   (see useHardwareScanner: <80ms between keys, Enter/Tab terminator).
//   Shortcuts therefore use F-keys and Ctrl/Cmd chords, which scanners never
//   send, plus a few printable keys ("/", "+", "-") that the hook defers
//   briefly so a scanner burst starting with one of those characters cancels
//   the shortcut instead of triggering it.
// - While the cashier is typing in an input/textarea/select, printable
//   shortcuts never fire. F-keys and Ctrl/Cmd+Enter still work because they
//   cannot be part of typed text or a scanned barcode.
// - Key repeat is ignored so holding F9 cannot open payment and then confirm
//   the sale with the auto-repeat events.

export type CashierShortcutContext = "till" | "payment";

export type CashierShortcutAction =
  | "focus-search"
  | "pay"
  | "hold-order"
  | "clear-cart"
  | "qty-increase"
  | "qty-decrease"
  | "exact-cash"
  | "confirm-payment"
  | "close-payment"
  | "escape";

export interface CashierShortcutKeyEvent {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  /** True when focus is in an input, textarea, select, or contentEditable. */
  isTypingTarget?: boolean;
}

export interface ResolvedCashierShortcut {
  action: CashierShortcutAction;
  /**
   * Printable-key shortcuts must wait out a possible scanner burst before
   * firing; F-key / chord shortcuts fire immediately.
   */
  deferForScannerBurst: boolean;
}

/** Longer than the scanner hook's 80ms max inter-key delay. */
export const SCANNER_BURST_DEFER_MS = 90;

export function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  return Boolean(
    element &&
      (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName))
  );
}

export function resolveCashierShortcut(
  event: CashierShortcutKeyEvent,
  context: CashierShortcutContext
): ResolvedCashierShortcut | null {
  if (event.repeat || event.altKey) {
    return null;
  }

  const chord = Boolean(event.ctrlKey || event.metaKey);

  if (event.key === "Escape") {
    return {
      action: context === "payment" ? "close-payment" : "escape",
      deferForScannerBurst: false
    };
  }

  // Ctrl/Cmd+Enter mirrors F9: open payment at the till, confirm inside it.
  if (chord && event.key === "Enter") {
    return {
      action: context === "payment" ? "confirm-payment" : "pay",
      deferForScannerBurst: false
    };
  }
  if (chord) {
    return null;
  }

  switch (event.key) {
    case "F2":
      return {
        action: context === "payment" ? "exact-cash" : "focus-search",
        deferForScannerBurst: false
      };
    case "F9":
      return {
        action: context === "payment" ? "confirm-payment" : "pay",
        deferForScannerBurst: false
      };
    case "F4":
      return context === "till" ? { action: "hold-order", deferForScannerBurst: false } : null;
    case "F8":
      return context === "till" ? { action: "clear-cart", deferForScannerBurst: false } : null;
    default:
      break;
  }

  // Printable shortcuts: till only, never while typing, always deferred so a
  // scanner burst (e.g. a barcode starting with "/" or "-") cancels them.
  if (context !== "till" || event.isTypingTarget) {
    return null;
  }

  switch (event.key) {
    case "/":
      return { action: "focus-search", deferForScannerBurst: true };
    case "+":
    case "=":
      return { action: "qty-increase", deferForScannerBurst: true };
    case "-":
    case "_":
      return { action: "qty-decrease", deferForScannerBurst: true };
    default:
      return null;
  }
}
