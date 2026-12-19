import { describe, expect, it } from "vitest";
import { resolveCashierShortcut } from "./cashierShortcuts";

describe("resolveCashierShortcut at the till", () => {
  it("maps F2 and / to focus-search, deferring only the printable key", () => {
    expect(resolveCashierShortcut({ key: "F2" }, "till")).toEqual({
      action: "focus-search",
      deferForScannerBurst: false
    });
    expect(resolveCashierShortcut({ key: "/" }, "till")).toEqual({
      action: "focus-search",
      deferForScannerBurst: true
    });
  });

  it("maps F9 and Ctrl/Cmd+Enter to pay", () => {
    expect(resolveCashierShortcut({ key: "F9" }, "till")?.action).toBe("pay");
    expect(resolveCashierShortcut({ key: "Enter", ctrlKey: true }, "till")?.action).toBe("pay");
    expect(resolveCashierShortcut({ key: "Enter", metaKey: true }, "till")?.action).toBe("pay");
  });

  it("maps F4 to hold-order and F8 to clear-cart", () => {
    expect(resolveCashierShortcut({ key: "F4" }, "till")?.action).toBe("hold-order");
    expect(resolveCashierShortcut({ key: "F8" }, "till")?.action).toBe("clear-cart");
  });

  it("maps +/- (and unshifted =/_) to last-line quantity, deferred for scanner bursts", () => {
    for (const key of ["+", "="]) {
      expect(resolveCashierShortcut({ key }, "till")).toEqual({
        action: "qty-increase",
        deferForScannerBurst: true
      });
    }
    for (const key of ["-", "_"]) {
      expect(resolveCashierShortcut({ key }, "till")).toEqual({
        action: "qty-decrease",
        deferForScannerBurst: true
      });
    }
  });

  it("never fires printable shortcuts while typing, but F-keys and chords still work", () => {
    for (const key of ["/", "+", "-"]) {
      expect(resolveCashierShortcut({ key, isTypingTarget: true }, "till")).toBeNull();
    }
    expect(resolveCashierShortcut({ key: "F2", isTypingTarget: true }, "till")?.action).toBe(
      "focus-search"
    );
    expect(resolveCashierShortcut({ key: "F9", isTypingTarget: true }, "till")?.action).toBe("pay");
    expect(
      resolveCashierShortcut({ key: "Enter", ctrlKey: true, isTypingTarget: true }, "till")?.action
    ).toBe("pay");
  });

  it("ignores scanner-burst characters, plain Enter, Alt combos, and key repeat", () => {
    // A barcode burst is digits/letters ending in Enter/Tab: none may trigger.
    for (const key of ["8", "9", "0", "a", "Enter", "Tab"]) {
      expect(resolveCashierShortcut({ key }, "till")).toBeNull();
    }
    expect(resolveCashierShortcut({ key: "F9", altKey: true }, "till")).toBeNull();
    expect(resolveCashierShortcut({ key: "F4", altKey: true }, "till")).toBeNull();
    // Holding F9 must not open payment and confirm it via auto-repeat.
    expect(resolveCashierShortcut({ key: "F9", repeat: true }, "till")).toBeNull();
    expect(resolveCashierShortcut({ key: "+", repeat: true }, "till")).toBeNull();
  });

  it("maps Escape to the till escape action even while typing", () => {
    expect(resolveCashierShortcut({ key: "Escape", isTypingTarget: true }, "till")?.action).toBe(
      "escape"
    );
  });
});

describe("resolveCashierShortcut in the payment modal", () => {
  it("maps F2 to exact-cash and F9 / Ctrl+Enter to confirm-payment", () => {
    expect(resolveCashierShortcut({ key: "F2" }, "payment")?.action).toBe("exact-cash");
    expect(resolveCashierShortcut({ key: "F9" }, "payment")?.action).toBe("confirm-payment");
    expect(resolveCashierShortcut({ key: "Enter", ctrlKey: true }, "payment")?.action).toBe(
      "confirm-payment"
    );
  });

  it("maps Escape to close-payment", () => {
    expect(resolveCashierShortcut({ key: "Escape" }, "payment")?.action).toBe("close-payment");
  });

  it("does not leak till-only or printable shortcuts into payment", () => {
    for (const key of ["F4", "F8", "/", "+", "-"]) {
      expect(resolveCashierShortcut({ key }, "payment")).toBeNull();
    }
  });
});
