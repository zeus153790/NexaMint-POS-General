import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  TERMINAL_IDLE_TIMEOUT_MS,
  cashierSessionMatchesPinResult,
  classifyTerminalSessionError,
  clearCashierTerminalSession,
  consumeCashierSessionNotice,
  getCashierTerminalSession,
  inspectCashierTerminalSession,
  isCashierSessionIdleLocked,
  isCashierSessionRestoreEligible,
  lockCashierTerminalSession,
  markCashierTerminalSessionUnlocked,
  parseCashierTerminalSession,
  saveCashierTerminalSession,
  setCashierSessionNotice,
  touchCashierTerminalSessionActivity,
  type CashierTerminalSession
} from "./terminalSession";

class FakeStorage {
  private values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}

const KEY = "nexamint-pos-cashier-terminal-session";
let local: FakeStorage;
let sessionStorageFake: FakeStorage;

function makeSession(overrides: Partial<CashierTerminalSession> = {}): CashierTerminalSession {
  const now = Date.now();
  return {
    storeId: "store-1",
    token: "terminal-token",
    expiresAt: new Date(now + 12 * 60 * 60 * 1000).toISOString(),
    issuedAt: new Date(now).toISOString(),
    cashierId: "cashier-1",
    cashierName: "Aye Aye",
    cashierRole: "cashier",
    branchId: "branch-1",
    branchName: "Main branch",
    deviceId: "device-1",
    terminalLabel: "POS terminal",
    activeShiftId: "shift-1",
    locked: false,
    lastActivityAt: new Date(now).toISOString(),
    ...overrides
  };
}

beforeEach(() => {
  local = new FakeStorage();
  sessionStorageFake = new FakeStorage();
  (globalThis as { window?: unknown }).window = {
    localStorage: local,
    sessionStorage: sessionStorageFake
  };
});

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe("cashier session persistence (refresh must not log out)", () => {
  it("saves to localStorage, not sessionStorage, with lock/activity/shift context", () => {
    const saved = makeSession();
    saveCashierTerminalSession(saved);
    expect(local.getItem(KEY)).toContain("terminal-token");
    expect(sessionStorageFake.getItem(KEY)).toBeNull();
    expect(getCashierTerminalSession("store-1")).toEqual(saved);
  });

  it("migrates a legacy sessionStorage session into localStorage", () => {
    const legacy = makeSession({ locked: undefined, lastActivityAt: undefined });
    sessionStorageFake.setItem(KEY, JSON.stringify(legacy));
    const restored = getCashierTerminalSession("store-1");
    expect(restored?.token).toBe("terminal-token");
    expect(restored?.locked).toBe(false);
    expect(restored?.lastActivityAt).toBeTruthy();
    expect(sessionStorageFake.getItem(KEY)).toBeNull();
    expect(local.getItem(KEY)).toContain("terminal-token");
  });

  it("never resurrects a stale legacy copy over the localStorage session", () => {
    saveCashierTerminalSession(makeSession({ token: "new-token" }));
    sessionStorageFake.setItem(KEY, JSON.stringify(makeSession({ token: "old-token" })));
    expect(getCashierTerminalSession("store-1")?.token).toBe("new-token");
    expect(sessionStorageFake.getItem(KEY)).toBeNull();
  });

  it("reports an expired session for the lock-screen notice, then clears", () => {
    saveCashierTerminalSession(
      makeSession({ expiresAt: new Date(Date.now() - 1000).toISOString() })
    );
    expect(getCashierTerminalSession("store-1")).toBeUndefined();
    expect(inspectCashierTerminalSession("store-1").status).toBe("expired");
    clearCashierTerminalSession();
    expect(inspectCashierTerminalSession("store-1").status).toBe("none");
    expect(local.getItem(KEY)).toBeNull();
  });

  it("treats corrupt storage as invalid and removes it", () => {
    local.setItem(KEY, "{not json");
    expect(inspectCashierTerminalSession("store-1").status).toBe("invalid");
    expect(getCashierTerminalSession("store-1")).toBeUndefined();
    expect(local.getItem(KEY)).toBeNull();
  });

  it("a lookup for another store never clears this store's session", () => {
    saveCashierTerminalSession(makeSession());
    expect(getCashierTerminalSession("other-store")).toBeUndefined();
    expect(inspectCashierTerminalSession("other-store").status).toBe("none");
    expect(getCashierTerminalSession("store-1")?.token).toBe("terminal-token");
  });

  it("lock retains branch/shift; unlock stamps activity; logout clears", () => {
    saveCashierTerminalSession(makeSession());
    const locked = lockCashierTerminalSession();
    expect(locked?.locked).toBe(true);
    expect(locked?.branchId).toBe("branch-1");
    expect(locked?.activeShiftId).toBe("shift-1");
    expect(getCashierTerminalSession("store-1")?.locked).toBe(true);

    const unlocked = markCashierTerminalSessionUnlocked();
    expect(unlocked?.locked).toBe(false);
    expect(unlocked?.activeShiftId).toBe("shift-1");

    clearCashierTerminalSession();
    expect(getCashierTerminalSession("store-1")).toBeUndefined();
  });

  it("activity touch is throttled and never touches a locked session", () => {
    const now = Date.now();
    saveCashierTerminalSession(
      makeSession({ lastActivityAt: new Date(now - 10_000).toISOString() })
    );
    expect(touchCashierTerminalSessionActivity(now)).toBe(false);
    expect(touchCashierTerminalSessionActivity(now + 60_000)).toBe(true);
    expect(getCashierTerminalSession("store-1")?.lastActivityAt).toBe(
      new Date(now + 60_000).toISOString()
    );

    lockCashierTerminalSession();
    expect(touchCashierTerminalSessionActivity(now + 10 * 60_000)).toBe(false);
  });
});

describe("restore eligibility and idle lock", () => {
  it("unlocked, unexpired, recently active session restores without PIN", () => {
    expect(isCashierSessionRestoreEligible(makeSession(), "store-1")).toBe(true);
  });

  it("locked, idle, expired, wrong-store, or context-free sessions do not auto-restore", () => {
    const now = Date.now();
    expect(isCashierSessionRestoreEligible(makeSession({ locked: true }), "store-1", now)).toBe(false);
    expect(
      isCashierSessionRestoreEligible(
        makeSession({ lastActivityAt: new Date(now - TERMINAL_IDLE_TIMEOUT_MS).toISOString() }),
        "store-1",
        now
      )
    ).toBe(false);
    expect(
      isCashierSessionRestoreEligible(
        makeSession({ expiresAt: new Date(now - 1).toISOString() }),
        "store-1",
        now
      )
    ).toBe(false);
    expect(isCashierSessionRestoreEligible(makeSession(), "other-store", now)).toBe(false);
    expect(isCashierSessionRestoreEligible(makeSession({ branchId: undefined }), "store-1", now)).toBe(false);
    expect(isCashierSessionRestoreEligible(makeSession({ cashierRole: undefined }), "store-1", now)).toBe(false);
    expect(isCashierSessionRestoreEligible(undefined, "store-1", now)).toBe(false);
  });

  it("idle decision: locked or 20min inactive locks, missing stamp does not", () => {
    const now = Date.now();
    expect(isCashierSessionIdleLocked(makeSession({ locked: true }), now)).toBe(true);
    expect(
      isCashierSessionIdleLocked(
        makeSession({ lastActivityAt: new Date(now - TERMINAL_IDLE_TIMEOUT_MS - 1).toISOString() }),
        now
      )
    ).toBe(true);
    expect(isCashierSessionIdleLocked(makeSession(), now)).toBe(false);
    expect(isCashierSessionIdleLocked(makeSession({ lastActivityAt: undefined }), now)).toBe(false);
  });
});

describe("revoked vs offline classification", () => {
  it("server session/device rejection is revoked (clear + notice)", () => {
    expect(classifyTerminalSessionError("Cashier terminal session is invalid or expired")).toBe("revoked");
    expect(classifyTerminalSessionError("Store access denied")).toBe("revoked");
    expect(classifyTerminalSessionError("Terminal device is not registered for this shop")).toBe("revoked");
  });

  it("network failure is offline (restore cached, revalidate later)", () => {
    expect(classifyTerminalSessionError("TypeError: Failed to fetch")).toBe("offline");
    expect(classifyTerminalSessionError("Network request timed out")).toBe("offline");
  });

  it("unknown errors keep the session for a PIN retry", () => {
    expect(classifyTerminalSessionError("function get_terminal_catalog does not exist")).toBe("other");
    expect(classifyTerminalSessionError(undefined)).toBe("other");
  });
});

describe("locked terminal only reopens for the same cashier", () => {
  it("matches by cashier id and rejects a different cashier", () => {
    const locked = makeSession({ locked: true });
    expect(
      cashierSessionMatchesPinResult(locked, { cashierId: "cashier-1", branchId: "branch-1", deviceId: "device-1" })
    ).toBe(true);
    expect(
      cashierSessionMatchesPinResult(locked, { cashierId: "cashier-2", branchId: "branch-1", deviceId: "device-1" })
    ).toBe(false);
  });

  it("legacy sessions without cashier id fall back to branch + device", () => {
    const locked = makeSession({ locked: true, cashierId: undefined });
    expect(cashierSessionMatchesPinResult(locked, { branchId: "branch-1", deviceId: "device-1" })).toBe(true);
    expect(cashierSessionMatchesPinResult(locked, { branchId: "branch-2", deviceId: "device-1" })).toBe(false);
    expect(cashierSessionMatchesPinResult(locked, { branchId: "branch-1", deviceId: "device-2" })).toBe(false);
  });
});

describe("parse + notice", () => {
  it("normalizes unknown fields away and drops an invalid role", () => {
    const parsed = parseCashierTerminalSession(
      JSON.stringify({ ...makeSession(), cashierRole: "owner", extra: "x" })
    );
    expect(parsed.status).toBe("valid");
    if (parsed.status === "valid") {
      expect(parsed.session.cashierRole).toBeUndefined();
      expect(parsed.session).not.toHaveProperty("extra");
    }
    expect(parseCashierTerminalSession(null).status).toBe("invalid");
    expect(parseCashierTerminalSession("{}").status).toBe("invalid");
  });

  it("session notice is one-shot", () => {
    setCashierSessionNotice("revoked");
    expect(consumeCashierSessionNotice()).toBe("revoked");
    expect(consumeCashierSessionNotice()).toBeUndefined();
  });
});

describe("wiring: lock vs logout, restore validation, owner precedence", () => {
  const app = Object.values(
    import.meta.glob<string>("../App.tsx", { query: "?raw", import: "default", eager: true })
  )[0];
  const lockScreen = Object.values(
    import.meta.glob<string>("../components/LockScreen.tsx", { query: "?raw", import: "default", eager: true })
  )[0];

  it("idle timeout locks (retains) instead of clearing the session", () => {
    const idleBlock = app.slice(app.indexOf("lockForInactivity"), app.indexOf("scheduleIdleLock ="));
    expect(idleBlock).toContain("lockCashierTerminalSession()");
    expect(idleBlock).not.toContain("clearCashierTerminalSession()");
  });

  it("header has separate Lock (retain) and Logout (clear) actions", () => {
    expect(app).toContain("lockOnly");
    expect(app).toContain("logoutTerminal");
    expect(app).toContain('t("app.lockTerminal")');
    expect(app).toContain('t("app.logoutTerminal")');
  });

  it("startup restore validates via catalog + checkout settings, owner intent first, demo untouched", () => {
    expect(lockScreen).toContain("isCashierSessionRestoreEligible");
    expect(lockScreen).toContain("listTerminalStoreProducts(storeId, session.token)");
    expect(lockScreen).toContain("getStoreCheckoutSettings(storeId, session.token)");
    expect(lockScreen).toContain("getRememberedOwnerWorkspace() || ownerRestoreStarted.current");
    expect(lockScreen).toContain("IS_DEMO_MODE");
    expect(lockScreen).toContain("navigator.onLine");
    expect(lockScreen).toContain("cashierSessionMatchesPinResult");
    expect(lockScreen).toContain("lock.logoutSwitchCashier");
  });
});
