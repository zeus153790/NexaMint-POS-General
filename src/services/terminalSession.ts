import type { CashierRole } from "../types/pos";
import { isSupabaseConfigured, supabase } from "./supabase";

export interface CashierTerminalSession {
  storeId: string;
  token: string;
  expiresAt: string;
  /** Issued server-side after the PIN is checked for this specific terminal. */
  issuedAt?: string;
  cashierId?: string;
  cashierName?: string;
  cashierRole?: CashierRole;
  branchId?: string;
  branchName?: string;
  deviceId?: string;
  terminalLabel?: string;
  activeShiftId?: string;
  /**
   * True after an explicit Lock or the idle timeout. A locked session is
   * retained (branch/shift context included) but the terminal stays on the
   * PIN screen until the same cashier re-enters their PIN. Logout clears
   * the session entirely instead.
   */
  locked?: boolean;
  /** Last cashier activity, ISO string. Drives the idle-lock decision on refresh. */
  lastActivityAt?: string;
}

const STORAGE_KEY = "nexamint-pos-cashier-terminal-session";
const DEVICE_KEY_PREFIX = "nexamint-pos-cashier-terminal-device:";
const NOTICE_KEY = "nexamint-pos-cashier-session-notice";

/** Shared shop terminals lock (not log out) after this much inactivity. */
export const TERMINAL_IDLE_TIMEOUT_MS = 20 * 60 * 1000;

// Session persistence tradeoff (Zeus chose this 2026-12-20, "Option 1"):
// the cashier session token lives in localStorage so a page refresh or a
// browser restart does not log the cashier out mid-shift. localStorage is
// readable by any JavaScript running on this origin, so an XSS bug could
// exfiltrate the token and it would survive a restart — unlike the old
// sessionStorage copy, which died with the tab (but was equally readable
// by XSS while the tab was open). The exposure is bounded: the token is a
// restricted cashier-only credential (never the owner session, never cost
// data), it is bound server-side to this registered terminal device and
// branch, it expires server-side after 12 hours, and the owner can revoke
// the device/session at any time. The PIN itself is never stored. The
// device token already lived in localStorage under the same reasoning.
function localStore(): Storage | undefined {
  try {
    return typeof window !== "undefined" ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

function sessionStore(): Storage | undefined {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : undefined;
  } catch {
    return undefined;
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export type ParsedCashierSession =
  | { status: "valid"; session: CashierTerminalSession }
  | { status: "expired"; session: CashierTerminalSession }
  | { status: "invalid" };

/** Pure parse/validation, exported for tests. Never throws. */
export function parseCashierTerminalSession(rawValue: string | null | undefined, now = Date.now()): ParsedCashierSession {
  if (!rawValue) {
    return { status: "invalid" };
  }
  try {
    const raw = JSON.parse(rawValue) as Partial<CashierTerminalSession>;
    if (
      typeof raw.storeId !== "string" ||
      !raw.storeId ||
      typeof raw.token !== "string" ||
      !raw.token ||
      typeof raw.expiresAt !== "string" ||
      !Number.isFinite(new Date(raw.expiresAt).getTime())
    ) {
      return { status: "invalid" };
    }
    const session: CashierTerminalSession = {
      storeId: raw.storeId,
      token: raw.token,
      expiresAt: raw.expiresAt,
      issuedAt: optionalString(raw.issuedAt),
      cashierId: optionalString(raw.cashierId),
      cashierName: optionalString(raw.cashierName),
      cashierRole: raw.cashierRole === "manager" || raw.cashierRole === "cashier" ? raw.cashierRole : undefined,
      branchId: optionalString(raw.branchId),
      branchName: optionalString(raw.branchName),
      deviceId: optionalString(raw.deviceId),
      terminalLabel: optionalString(raw.terminalLabel),
      activeShiftId: optionalString(raw.activeShiftId),
      locked: raw.locked === true,
      lastActivityAt: optionalString(raw.lastActivityAt)
    };
    return new Date(session.expiresAt).getTime() > now
      ? { status: "valid", session }
      : { status: "expired", session };
  } catch {
    return { status: "invalid" };
  }
}

/**
 * Read the saved session, migrating a legacy sessionStorage copy (written
 * by builds before localStorage persistence) into localStorage so an
 * already signed-in cashier survives the upgrade + refresh.
 */
function readStoredSession(): ParsedCashierSession {
  const local = localStore();
  const legacy = sessionStore();
  const localRaw = local?.getItem(STORAGE_KEY);
  if (localRaw) {
    // A stale legacy copy must never resurrect an older token.
    legacy?.removeItem(STORAGE_KEY);
    return parseCashierTerminalSession(localRaw);
  }
  const legacyRaw = legacy?.getItem(STORAGE_KEY);
  if (!legacyRaw) {
    return { status: "invalid" };
  }
  const parsed = parseCashierTerminalSession(legacyRaw);
  legacy?.removeItem(STORAGE_KEY);
  if (parsed.status === "valid") {
    const migrated: CashierTerminalSession = {
      ...parsed.session,
      locked: parsed.session.locked ?? false,
      lastActivityAt: parsed.session.lastActivityAt ?? new Date().toISOString()
    };
    local?.setItem(STORAGE_KEY, JSON.stringify(migrated));
    return { status: "valid", session: migrated };
  }
  return parsed;
}

export function saveCashierTerminalSession(session: CashierTerminalSession) {
  const local = localStore();
  if (!local) {
    return;
  }
  local.setItem(STORAGE_KEY, JSON.stringify(session));
  sessionStore()?.removeItem(STORAGE_KEY);
}

/**
 * The usable (unexpired) saved session, or undefined. An expired session is
 * left in place so the lock screen can tell the cashier it expired before
 * clearing it; a corrupt one is removed immediately. A session for another
 * store is never cleared by a mismatched lookup.
 */
export function getCashierTerminalSession(storeId?: string): CashierTerminalSession | undefined {
  const parsed = readStoredSession();
  if (parsed.status === "invalid") {
    if (localStore()?.getItem(STORAGE_KEY)) {
      clearCashierTerminalSession();
    }
    return undefined;
  }
  if (storeId && parsed.session.storeId !== storeId) {
    return undefined;
  }
  return parsed.status === "valid" ? parsed.session : undefined;
}

export type CashierSessionInspection =
  | { status: "none" }
  | { status: "valid"; session: CashierTerminalSession }
  | { status: "expired"; session: CashierTerminalSession }
  | { status: "invalid" };

/** Startup inspection for the lock screen: distinguishes expired from absent. */
export function inspectCashierTerminalSession(storeId?: string): CashierSessionInspection {
  const hadLocal = Boolean(localStore()?.getItem(STORAGE_KEY));
  const hadLegacy = Boolean(sessionStore()?.getItem(STORAGE_KEY));
  if (!hadLocal && !hadLegacy) {
    return { status: "none" };
  }
  const parsed = readStoredSession();
  if (parsed.status === "invalid") {
    return { status: "invalid" };
  }
  if (storeId && parsed.session.storeId !== storeId) {
    return { status: "none" };
  }
  return parsed;
}

export function clearCashierTerminalSession() {
  localStore()?.removeItem(STORAGE_KEY);
  sessionStore()?.removeItem(STORAGE_KEY);
}

/**
 * Security hardening M3: revoke the session token server-side so Lock
 * is a real boundary, not a UI flag. Fire-and-forget: offline lock
 * cannot reach the server and the token then stays valid until expiry
 * or owner revocation (documented residual risk). Unlock re-verifies
 * the PIN and mints a fresh session, so revoking here is safe.
 * Pre-migration the RPC is absent and this quietly does nothing.
 */
export function revokeTerminalSessionOnServer(session: CashierTerminalSession | undefined): void {
  if (!session || !isSupabaseConfigured || !supabase) {
    return;
  }
  void supabase
    .rpc("lock_terminal_session", {
      target_store_id: session.storeId,
      terminal_token: session.token
    })
    .then(
      () => undefined,
      () => undefined
    );
}

/** Lock: retain the session (branch/shift included), require the same PIN to reopen. */
export function lockCashierTerminalSession(): CashierTerminalSession | undefined {
  const session = getCashierTerminalSession();
  if (!session) {
    return undefined;
  }
  const locked = { ...session, locked: true };
  saveCashierTerminalSession(locked);
  revokeTerminalSessionOnServer(session);
  return locked;
}

export function markCashierTerminalSessionUnlocked(): CashierTerminalSession | undefined {
  const session = getCashierTerminalSession();
  if (!session) {
    return undefined;
  }
  const unlocked = { ...session, locked: false, lastActivityAt: new Date().toISOString() };
  saveCashierTerminalSession(unlocked);
  return unlocked;
}

/**
 * Record cashier activity, throttled so pointer/key handlers do not write
 * localStorage on every event. Returns true when a write happened.
 */
export function touchCashierTerminalSessionActivity(now = Date.now(), minIntervalMs = 30_000): boolean {
  const session = getCashierTerminalSession();
  if (!session || session.locked) {
    return false;
  }
  const last = session.lastActivityAt ? new Date(session.lastActivityAt).getTime() : 0;
  if (Number.isFinite(last) && now - last < minIntervalMs) {
    return false;
  }
  saveCashierTerminalSession({ ...session, lastActivityAt: new Date(now).toISOString() });
  return true;
}

/** True when an unlocked saved session has been idle past the lock timeout. */
export function isCashierSessionIdleLocked(session: CashierTerminalSession, now = Date.now()): boolean {
  if (session.locked) {
    return true;
  }
  const last = session.lastActivityAt ? new Date(session.lastActivityAt).getTime() : NaN;
  // No activity stamp (very old session): do not lock on upgrade; the
  // restore path stamps activity once the cashier is back in.
  return Number.isFinite(last) && now - last >= TERMINAL_IDLE_TIMEOUT_MS;
}

/**
 * Whether a saved session may be restored without a PIN: unexpired,
 * unlocked, recently active, for this store, and carrying the branch/role
 * context the terminal needs. Anything else goes through the PIN screen
 * (locked/idle) or is cleared (expired/revoked).
 */
export function isCashierSessionRestoreEligible(
  session: CashierTerminalSession | undefined,
  storeId: string | undefined,
  now = Date.now()
): session is CashierTerminalSession {
  return Boolean(
    session &&
      storeId &&
      session.storeId === storeId &&
      new Date(session.expiresAt).getTime() > now &&
      !isCashierSessionIdleLocked(session, now) &&
      session.branchId &&
      session.branchName &&
      session.cashierRole
  );
}

/**
 * Classify a catalog/settings validation failure during restore. A revoked
 * or expired server session must clear local state; a network failure must
 * not log the cashier out — the terminal restores offline and revalidates
 * when connectivity returns.
 */
export function classifyTerminalSessionError(message: string | undefined): "revoked" | "offline" | "other" {
  const text = (message ?? "").toLowerCase();
  if (!text) {
    return "other";
  }
  if (
    text.includes("cashier terminal session is invalid or expired") ||
    text.includes("store access denied") ||
    text.includes("terminal device is not registered") ||
    text.includes("session is invalid") ||
    text.includes("revoked")
  ) {
    return "revoked";
  }
  if (
    text.includes("failed to fetch") ||
    text.includes("network") ||
    text.includes("load failed") ||
    text.includes("fetch") ||
    text.includes("timeout") ||
    text.includes("timed out") ||
    text.includes("offline")
  ) {
    return "offline";
  }
  return "other";
}

/**
 * A locked terminal only reopens for the same cashier. When either side has
 * no cashier id (legacy session), fall back to branch+device identity.
 */
export function cashierSessionMatchesPinResult(
  lockedSession: CashierTerminalSession,
  result: { cashierId?: string; branchId?: string; deviceId?: string }
): boolean {
  if (lockedSession.cashierId && result.cashierId) {
    return lockedSession.cashierId === result.cashierId;
  }
  return Boolean(
    lockedSession.branchId &&
      result.branchId === lockedSession.branchId &&
      (!lockedSession.deviceId || !result.deviceId || lockedSession.deviceId === result.deviceId)
  );
}

export interface CashierTerminalDevice {
  storeId: string;
  token: string;
  branchId?: string;
  branchName?: string;
  deviceId?: string;
  label?: string;
}

export function saveCashierTerminalDevice(device: CashierTerminalDevice) {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") {
    return;
  }

  window.localStorage.setItem(`${DEVICE_KEY_PREFIX}${device.storeId}`, JSON.stringify(device));
}

export function getCashierTerminalDevice(storeId?: string): CashierTerminalDevice | undefined {
  if (!storeId || typeof window === "undefined" || typeof window.localStorage === "undefined") {
    return undefined;
  }

  const rawValue = window.localStorage.getItem(`${DEVICE_KEY_PREFIX}${storeId}`)?.trim();
  if (!rawValue) {
    return undefined;
  }

  // Devices created by older NexaMint versions stored only the token. Keep that
  // terminal usable until its owner re-registers it against a branch.
  if (!rawValue.startsWith("{")) {
    return { storeId, token: rawValue };
  }

  try {
    const device = JSON.parse(rawValue) as Partial<CashierTerminalDevice>;
    if (typeof device.token !== "string" || !device.token.trim()) {
      return undefined;
    }
    return {
      storeId,
      token: device.token,
      branchId: typeof device.branchId === "string" ? device.branchId : undefined,
      branchName: typeof device.branchName === "string" ? device.branchName : undefined,
      deviceId: typeof device.deviceId === "string" ? device.deviceId : undefined,
      label: typeof device.label === "string" ? device.label : undefined
    };
  } catch {
    return undefined;
  }
}

export function clearCashierTerminalDevice(storeId?: string) {
  if (storeId && typeof window !== "undefined" && typeof window.localStorage !== "undefined") {
    window.localStorage.removeItem(`${DEVICE_KEY_PREFIX}${storeId}`);
  }
}

export type CashierSessionNotice = "expired" | "revoked";

/**
 * One-shot notice for the lock screen when a session is cleared outside it
 * (expiry timer, revoked-session revalidation), so the cashier learns why
 * they are back at the PIN screen instead of silently logged out.
 */
export function setCashierSessionNotice(notice: CashierSessionNotice) {
  try {
    sessionStore()?.setItem(NOTICE_KEY, notice);
  } catch {
    // Notice is best-effort; clearing the session is the important part.
  }
}

export function consumeCashierSessionNotice(): CashierSessionNotice | undefined {
  try {
    const value = sessionStore()?.getItem(NOTICE_KEY);
    sessionStore()?.removeItem(NOTICE_KEY);
    return value === "expired" || value === "revoked" ? value : undefined;
  } catch {
    return undefined;
  }
}
