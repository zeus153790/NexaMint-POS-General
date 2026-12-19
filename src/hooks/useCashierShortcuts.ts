import { useEffect, useRef } from "react";
import {
  isTypingTarget,
  resolveCashierShortcut,
  SCANNER_BURST_DEFER_MS,
  type CashierShortcutAction,
  type CashierShortcutContext
} from "../utils/cashierShortcuts";

interface UseCashierShortcutsOptions {
  enabled: boolean;
  context: CashierShortcutContext;
  handlers: Partial<Record<CashierShortcutAction, () => void>>;
}

/**
 * Wires resolveCashierShortcut to window keydown. Printable shortcuts are
 * deferred by SCANNER_BURST_DEFER_MS: if another key arrives inside that
 * window the pending shortcut is cancelled, because the keys are a hardware
 * scanner burst, not a cashier shortcut. Pressing the same printable
 * shortcut again flushes the pending one immediately so rapid "+ + +"
 * quantity taps each count.
 */
export function useCashierShortcuts({ enabled, context, handlers }: UseCashierShortcutsOptions) {
  const handlersRef = useRef(handlers);

  useEffect(() => {
    handlersRef.current = handlers;
  }, [handlers]);

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    let pending: { action: CashierShortcutAction; timer: number } | null = null;

    const cancelPending = () => {
      if (pending) {
        window.clearTimeout(pending.timer);
        pending = null;
      }
    };

    const run = (action: CashierShortcutAction) => {
      handlersRef.current[action]?.();
    };

    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) {
        return;
      }

      const resolved = resolveCashierShortcut(
        {
          key: event.key,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          altKey: event.altKey,
          repeat: event.repeat,
          isTypingTarget: isTypingTarget(event.target)
        },
        context
      );

      if (pending && !event.repeat) {
        if (resolved?.action === pending.action && resolved.deferForScannerBurst) {
          // Same shortcut tapped again: count the pending one now, then
          // defer this press as usual below.
          const flushed = pending.action;
          cancelPending();
          run(flushed);
        } else {
          // Any other key inside the defer window means scanner burst (or
          // the cashier moved on) — the pending shortcut must not fire.
          cancelPending();
        }
      }

      if (!resolved || !handlersRef.current[resolved.action]) {
        return;
      }

      // Stop browser defaults (e.g. Firefox "/" quick-find) even for deferred
      // shortcuts. The scanner hook listens in the capture phase and reads
      // event.key directly, so this never eats a scanned barcode.
      event.preventDefault();

      if (!resolved.deferForScannerBurst) {
        run(resolved.action);
        return;
      }

      const { action } = resolved;
      pending = {
        action,
        timer: window.setTimeout(() => {
          pending = null;
          run(action);
        }, SCANNER_BURST_DEFER_MS)
      };
    }

    window.addEventListener("keydown", onKeyDown);
    return () => {
      cancelPending();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [context, enabled]);
}
