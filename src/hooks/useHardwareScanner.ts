import { useEffect, useRef } from "react";
import { normalizeScannedCode } from "../utils/scanner";

interface UseHardwareScannerOptions {
  enabled: boolean;
  onScan: (code: string) => void;
  minLength?: number;
  maxInterKeyDelayMs?: number;
  duplicateCooldownMs?: number;
  terminators?: string[];
  ignoreWhenInputFocused?: boolean;
}

const DEFAULT_TERMINATORS = ["Enter", "Tab"];

export function useHardwareScanner({
  enabled,
  onScan,
  minLength = 4,
  maxInterKeyDelayMs = 80,
  // Hardware scanners send one complete key sequence per physical scan, so a short
  // debounce stops key-bounce without dropping a cashier's next identical item.
  duplicateCooldownMs = 180,
  terminators = DEFAULT_TERMINATORS,
  ignoreWhenInputFocused = true
}: UseHardwareScannerOptions) {
  const buffer = useRef("");
  const lastKeyAt = useRef(0);
  const lastScan = useRef({ code: "", at: 0 });
  const onScanRef = useRef(onScan);

  useEffect(() => {
    onScanRef.current = onScan;
  }, [onScan]);

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    function emitScan() {
      const code = normalizeScannedCode(buffer.current);
      buffer.current = "";

      if (code.length < minLength) {
        return;
      }

      const now = Date.now();
      if (lastScan.current.code === code && now - lastScan.current.at < duplicateCooldownMs) {
        return;
      }

      lastScan.current = { code, at: now };
      onScanRef.current(code);
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }

      const target = event.target as HTMLElement | null;
      const isTextInput = Boolean(
        target &&
          (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
      );
      if (ignoreWhenInputFocused && isTextInput) {
        buffer.current = "";
        lastKeyAt.current = 0;
        return;
      }

      const now = Date.now();
      const isRapidInput = now - lastKeyAt.current < maxInterKeyDelayMs;
      lastKeyAt.current = now;

      if (terminators.includes(event.key)) {
        if (buffer.current.length >= minLength) {
          event.preventDefault();
          emitScan();
          return;
        }
        buffer.current = "";
        return;
      }

      if (event.key.length !== 1) {
        return;
      }

      buffer.current = isRapidInput ? buffer.current + event.key : event.key;
    }

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [duplicateCooldownMs, enabled, ignoreWhenInputFocused, maxInterKeyDelayMs, minLength, terminators]);
}
