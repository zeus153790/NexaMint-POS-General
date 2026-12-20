/**
 * Shared same-code scan cooldown for the camera scanner and the hardware
 * (keyboard-wedge) scanner.
 *
 * Why this exists: camera decoders report the same barcode on many successive
 * frames, and detection flickers — the code drops out for a few hundred
 * milliseconds and comes back even though the item never left the cashier's
 * hand. The old rule (re-arm after 320ms of absence + 160ms debounce) treated
 * that flicker as "item left and returned" and added the item again.
 *
 * The gate therefore requires BOTH conditions before the same code can be
 * accepted again in continuous camera mode:
 *   1. the code actually left the frame (no sighting for `absenceMs`), and
 *   2. `cooldownMs` has elapsed since the accepted scan.
 * A different barcode is always accepted immediately, so scanning a mixed
 * basket never waits. Hardware scanners send one key sequence per physical
 * trigger pull, so they use the same gate without the leaves-frame rule and
 * a short 300ms dedupe window against double-fires.
 */

export const CAMERA_SCAN_COOLDOWN_OPTIONS_MS = [0, 800, 1200, 2000] as const;
export type CameraScanCooldownMs = (typeof CAMERA_SCAN_COOLDOWN_OPTIONS_MS)[number];

export const DEFAULT_CAMERA_SCAN_COOLDOWN_MS: CameraScanCooldownMs = 1200;
export const HARDWARE_SCAN_DEDUPE_MS = 300;
/** A code unseen for this long counts as having left the camera frame. */
export const SCAN_ABSENCE_MS = 320;

/**
 * Device-only preference, like the language toggle and receipt settings:
 * camera behaviour is a property of this terminal, not shop data, so it is
 * never synced to Supabase and never affects another terminal.
 */
export const SCAN_COOLDOWN_STORAGE_KEY = "nexamint-pos-scan-cooldown-ms";

export function isCameraScanCooldownMs(value: unknown): value is CameraScanCooldownMs {
  return (
    typeof value === "number" &&
    (CAMERA_SCAN_COOLDOWN_OPTIONS_MS as readonly number[]).includes(value)
  );
}

/** Resolve a persisted/unknown value to a usable cooldown. Pure, for tests. */
export function resolveCameraScanCooldownMs(value: unknown): CameraScanCooldownMs {
  const parsed = typeof value === "string" ? Number(value) : value;
  return isCameraScanCooldownMs(parsed) ? parsed : DEFAULT_CAMERA_SCAN_COOLDOWN_MS;
}

export function getCameraScanCooldownMs(): CameraScanCooldownMs {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") {
    return DEFAULT_CAMERA_SCAN_COOLDOWN_MS;
  }
  try {
    return resolveCameraScanCooldownMs(window.localStorage.getItem(SCAN_COOLDOWN_STORAGE_KEY));
  } catch {
    return DEFAULT_CAMERA_SCAN_COOLDOWN_MS;
  }
}

export function saveCameraScanCooldownMs(cooldownMs: CameraScanCooldownMs) {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(SCAN_COOLDOWN_STORAGE_KEY, String(cooldownMs));
  } catch {
    // Scanning continues with the in-memory choice if storage is unavailable.
  }
}

export type ScanDecision =
  | { status: "accepted" }
  /**
   * `still-visible`: the same code never left the frame — normal decoder
   * repetition, stay silent. `cooldown`: the code left and came back (or a
   * hardware double-fire) inside the cooldown window — worth a subtle hint.
   */
  | { status: "ignored-repeat"; reason: "still-visible" | "cooldown" };

export interface ScanGateOptions {
  cooldownMs: number;
  /** Camera mode: same code must leave the frame before it can re-arm. */
  requireAbsence?: boolean;
  absenceMs?: number;
}

export interface ScanGate {
  observe: (code: string, now: number) => ScanDecision;
  /** Report a frame with no code in it (camera mode). */
  noteAbsent: (now: number) => void;
  setCooldownMs: (cooldownMs: number) => void;
  reset: () => void;
}

export function createScanGate({
  cooldownMs,
  requireAbsence = false,
  absenceMs = SCAN_ABSENCE_MS
}: ScanGateOptions): ScanGate {
  let cooldown = Math.max(0, cooldownMs);
  let lastAccepted = { code: "", at: Number.NEGATIVE_INFINITY };
  let visible = { code: "", lastSeenAt: Number.NEGATIVE_INFINITY };

  return {
    observe(code, now) {
      if (!code) {
        return { status: "ignored-repeat", reason: "still-visible" };
      }

      const sameAsAccepted = code === lastAccepted.code;
      const continuouslyVisible =
        visible.code === code && now - visible.lastSeenAt < absenceMs;
      visible = { code, lastSeenAt: now };

      if (!sameAsAccepted) {
        // A different barcode never waits, even inside another code's cooldown.
        lastAccepted = { code, at: now };
        return { status: "accepted" };
      }

      if (requireAbsence && continuouslyVisible) {
        // Held in front of the camera: never re-add, however long it stays.
        // The cashier must move it away and present it again (or use the
        // cart quantity + control, which is unchanged).
        return { status: "ignored-repeat", reason: "still-visible" };
      }

      if (now - lastAccepted.at < cooldown) {
        // Left and returned too soon — decoder flicker or a too-fast second
        // presentation. Because `visible` was just refreshed, holding it in
        // frame will not auto-add when the cooldown expires; it must leave
        // and be presented again. That is deliberate: auto-adding on expiry
        // would reintroduce the flicker double-add.
        return { status: "ignored-repeat", reason: "cooldown" };
      }

      lastAccepted = { code, at: now };
      return { status: "accepted" };
    },
    noteAbsent(now) {
      if (visible.code && now - visible.lastSeenAt >= absenceMs) {
        visible = { code: "", lastSeenAt: Number.NEGATIVE_INFINITY };
      }
    },
    setCooldownMs(nextCooldownMs) {
      cooldown = Math.max(0, nextCooldownMs);
    },
    reset() {
      lastAccepted = { code: "", at: Number.NEGATIVE_INFINITY };
      visible = { code: "", lastSeenAt: Number.NEGATIVE_INFINITY };
    }
  };
}
