import type { CashierRole } from "../types/pos";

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
}

const STORAGE_KEY = "nexamint-pos-cashier-terminal-session";
const DEVICE_KEY_PREFIX = "nexamint-pos-cashier-terminal-device:";

function canUseSessionStorage() {
  return typeof window !== "undefined" && typeof window.sessionStorage !== "undefined";
}

export function saveCashierTerminalSession(session: CashierTerminalSession) {
  if (!canUseSessionStorage()) {
    return;
  }

  window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
}

export function getCashierTerminalSession(storeId?: string): CashierTerminalSession | undefined {
  if (!canUseSessionStorage()) {
    return undefined;
  }

  try {
    const rawValue = window.sessionStorage.getItem(STORAGE_KEY);
    if (!rawValue) {
      return undefined;
    }

    const session = JSON.parse(rawValue) as Partial<CashierTerminalSession>;
    const isValid =
      typeof session.storeId === "string" &&
      typeof session.token === "string" &&
      typeof session.expiresAt === "string" &&
      Number.isFinite(new Date(session.expiresAt).getTime()) &&
      new Date(session.expiresAt).getTime() > Date.now() &&
      (!storeId || session.storeId === storeId);

    if (!isValid) {
      window.sessionStorage.removeItem(STORAGE_KEY);
      return undefined;
    }

    return session as CashierTerminalSession;
  } catch {
    window.sessionStorage.removeItem(STORAGE_KEY);
    return undefined;
  }
}

export function clearCashierTerminalSession() {
  if (canUseSessionStorage()) {
    window.sessionStorage.removeItem(STORAGE_KEY);
  }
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
