import { useEffect, useRef, useState } from "react";
import { Building2, Eye, EyeOff, LockKeyhole, LogOut, ReceiptText, ShieldCheck, UserRound } from "lucide-react";
import {
  listPlatformClients,
  registerCashierTerminalDevice,
  signOutPlatformSession,
  signInPlatformAdmin,
  signInPlatformClientOwner,
  getCurrentPlatformClientOwner,
  verifyPlatformClientCashierPin
} from "../services/platformClientService";
import { listStoreBranches } from "../services/branchService";
import { listStoreActivity, listStoreProducts, listTerminalStoreProducts } from "../services/catalogService";
import { getStoreCheckoutSettings } from "../services/storeSettingsService";
import { isSupabaseConfigured } from "../services/supabase";
import { IS_DEMO_MODE } from "../config/appMode";
import { syncQueuedCatalogOperations } from "../services/syncService";
import { clearRememberedOwnerWorkspace, getRememberedOwnerWorkspace, rememberOwnerWorkspace } from "../services/ownerWorkspaceSession";
import {
  cashierSessionMatchesPinResult,
  classifyTerminalSessionError,
  clearCashierTerminalSession,
  clearCashierTerminalDevice,
  consumeCashierSessionNotice,
  getCashierTerminalDevice,
  getCashierTerminalSession,
  inspectCashierTerminalSession,
  isCashierSessionIdleLocked,
  isCashierSessionRestoreEligible,
  lockCashierTerminalSession,
  markCashierTerminalSessionUnlocked,
  saveCashierTerminalDevice,
  saveCashierTerminalSession,
  type CashierTerminalSession
} from "../services/terminalSession";
import { canClientOpen, usePOSStore } from "../stores/posStore";
import type { Branch, SessionRole } from "../types/pos";
import { useT } from "../i18n/language";
import { LanguageToggle } from "./LanguageToggle";
import { getTerminalPinLockStatus } from "../services/staffService";
import { formatDateTime } from "../utils/currency";

type LockMode = Extract<SessionRole, "client" | "super_admin">;

function readableError(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function LockScreen() {
  const t = useT();
  const ownerRestoreStarted = useRef(false);
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [mode, setMode] = useState<LockMode>("client");
  const cashierName = usePOSStore((state) => state.cashierName);
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const replaceClientsForSession = usePOSStore((state) => state.replaceClientsForSession);
  const setProductsForActiveTenant = usePOSStore((state) => state.setProductsForActiveTenant);
  const setActivityForActiveTenant = usePOSStore((state) => state.setActivityForActiveTenant);
  const setTaxRate = usePOSStore((state) => state.setTaxRate);
  const setActiveClient = usePOSStore((state) => state.setActiveClient);
  const branches = usePOSStore((state) => state.branches);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const setBranches = usePOSStore((state) => state.setBranches);
  const setStoreProfile = usePOSStore((state) => state.setStoreProfile);
  const unlockClientSession = usePOSStore((state) => state.unlockClientSession);
  const unlockVerifiedClientSession = usePOSStore((state) => state.unlockVerifiedClientSession);
  const clearLockedCart = usePOSStore((state) => state.clearLockedCart);
  const unlockShopOwnerSession = usePOSStore((state) => state.unlockShopOwnerSession);
  const unlockAdmin = usePOSStore((state) => state.unlockAdmin);
  const demoAdminPin = usePOSStore((state) => state.demoAdminPin);
  const unlockAdminSession = usePOSStore((state) => state.unlockAdminSession);

  const [draftCashierName, setDraftCashierName] = useState(cashierName);
  const [ownerEmail, setOwnerEmail] = useState("");
  const [ownerPassword, setOwnerPassword] = useState("");
  const [terminalLabel, setTerminalLabel] = useState("POS terminal");
  const [terminalBranchId, setTerminalBranchId] = useState("");
  const [adminEmail, setAdminEmail] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [showOwnerPassword, setShowOwnerPassword] = useState(false);
  const [showAdminPassword, setShowAdminPassword] = useState(false);
  const [accountNote, setAccountNote] = useState("");
  const [loadingAccount, setLoadingAccount] = useState(false);
  const [restoringCashier, setRestoringCashier] = useState(false);
  const [lockedSession, setLockedSession] = useState<CashierTerminalSession | undefined>(undefined);
  const cashierRestoreAttemptRef = useRef("");
  const [loadedClientId, setLoadedClientId] = useState("");
  const [ownerAuthenticatedClientId, setOwnerAuthenticatedClientId] = useState("");
  const activeClient = clients.find((client) => client.id === activeClientId) ?? clients[0];
  const rememberedProvisionedClient = Boolean(isSupabaseConfigured && activeClientId && activeClient?.storeId);
  const terminalDevice = getCashierTerminalDevice(activeClient?.storeId);
  const terminalReady = IS_DEMO_MODE || !activeClient?.storeId || Boolean(terminalDevice?.branchId);
  const [showOwnerLogin, setShowOwnerLogin] = useState(!rememberedProvisionedClient);
  const clientAccountLoaded = Boolean(
    IS_DEMO_MODE ||
      (loadedClientId && activeClient?.id === loadedClientId) ||
      rememberedProvisionedClient
  );
  const usesManagedCashierProfiles = Boolean(isSupabaseConfigured && activeClient?.storeId && clientAccountLoaded);

  useEffect(() => {
    if (mode === "client" && rememberedProvisionedClient && activeClient?.id) {
      setLoadedClientId(activeClient.id);
      setShowOwnerLogin(false);
    }
  }, [activeClient?.id, mode, rememberedProvisionedClient]);

  const registerTerminalForBranch = async () => {
    if (!activeClient?.storeId || ownerAuthenticatedClientId !== activeClient.id) {
      setError(t("lock.signInOwnerToRegister"));
      return;
    }

    const selectedBranch =
      branches.find((branch) => branch.id === terminalBranchId && branch.isActive) ??
      branches.find((branch) => branch.id === activeBranchId && branch.isActive) ??
      branches.find((branch) => branch.isDefault && branch.isActive) ??
      branches.find((branch) => branch.isActive);
    if (!selectedBranch) {
      setError(t("lock.loadBranchesFirst"));
      return;
    }

    setLoadingAccount(true);
    setError("");
    try {
      const result = await registerCashierTerminalDevice(activeClient.storeId, terminalLabel, selectedBranch.id);
      if (!result.deviceToken || !result.branchId) {
        setError(result.error ?? result.skippedReason ?? t("lock.couldNotSecureTerminal"));
        return;
      }

      saveCashierTerminalDevice({
        storeId: activeClient.storeId,
        token: result.deviceToken,
        branchId: result.branchId,
        branchName: result.branchName ?? selectedBranch.name,
        deviceId: result.deviceId,
        label: result.terminalLabel ?? (terminalLabel.trim() || "POS terminal")
      });
      setTerminalBranchId(result.branchId);
      setAccountNote(t("lock.terminalSecuredFor", { terminal: result.terminalLabel ?? t("lock.thisTerminal"), branch: result.branchName ?? selectedBranch.name }));
      setTerminalLabel("POS terminal");
      setPin("");
    } catch (error) {
      setError(readableError(error, "Could not secure this terminal."));
    } finally {
      setLoadingAccount(false);
    }
  };

  const loadClientOwnerAccount = async (restoreSession = false) => {
    if (!restoreSession && (!ownerEmail.trim() || !ownerPassword.trim())) {
      setError(t("lock.ownerCredentialsRequired"));
      return;
    }

    setLoadingAccount(true);
    setError("");
    setAccountNote("");
    try {
      const expectedClientId = getRememberedOwnerWorkspace();
      const result = restoreSession
        ? await getCurrentPlatformClientOwner()
        : await signInPlatformClientOwner(ownerEmail.trim(), ownerPassword);
      if (result.client) {
        if (restoreSession && expectedClientId && result.client.id !== expectedClientId) {
          clearRememberedOwnerWorkspace();
          setError(t("lock.accountMismatch"));
          return;
        }
        replaceClientsForSession([result.client]);
        setLoadedClientId(result.client.id);
        setOwnerAuthenticatedClientId(result.client.id);
        setShowOwnerLogin(false);
        setStoreProfile(result.client.businessName, draftCashierName);
        if (result.client.storeId) {
          const branchResult = await listStoreBranches(result.client.storeId).catch(
            (error): Awaited<ReturnType<typeof listStoreBranches>> => ({
              error: readableError(error, t("lock.couldNotLoadBranches"))
            })
          );
          if (branchResult.error || !branchResult.branches?.length) {
            setAccountNote(
              t("lock.ownerLoadedBranchUnavailable", { message: branchResult.error ?? t("lock.applyMigration") })
            );
            setOwnerPassword("");
            return;
          }

          const rememberedDevice = getCashierTerminalDevice(result.client.storeId);
          const deviceBranch = branchResult.branches.find(
            (branch) => branch.id === rememberedDevice?.branchId && branch.isActive
          );
          const selectedBranch =
            deviceBranch ??
            branchResult.branches.find((branch) => branch.id === terminalBranchId && branch.isActive) ??
            branchResult.branches.find((branch) => branch.id === activeBranchId && branch.isActive) ??
            branchResult.branches.find((branch) => branch.isDefault && branch.isActive) ??
            branchResult.branches.find((branch) => branch.isActive);

          if (!selectedBranch) {
            setAccountNote(t("lock.ownerLoadedNoBranch"));
            setOwnerPassword("");
            return;
          }

          // A registered terminal stays bound to its own branch. A cached branch
          // from another browser state is never allowed to override that binding.
          setBranches(branchResult.branches, selectedBranch.id);
          setTerminalBranchId(selectedBranch.id);

          // A local queue problem must not lock an owner out of their shop.
          const catalogSyncResult = await syncQueuedCatalogOperations(result.client.storeId).catch((error) => ({
            attempted: 0,
            synced: 0,
            failed: 0,
            lastError: readableError(error, t("lock.offlineQueueUnavailable"))
          }));
          const [catalogResult, activityResult, checkoutResult] = await Promise.all([
            listStoreProducts(result.client.storeId, selectedBranch.id).catch(
              (error): Awaited<ReturnType<typeof listStoreProducts>> => ({
                error: readableError(error, t("lock.couldNotLoadCatalog"))
              })
            ),
            listStoreActivity(result.client.storeId, selectedBranch.id).catch(
              (error): Awaited<ReturnType<typeof listStoreActivity>> => ({
                error: readableError(error, t("lock.couldNotLoadActivity"))
              })
            ),
            getStoreCheckoutSettings(result.client.storeId).catch(
              (error): Awaited<ReturnType<typeof getStoreCheckoutSettings>> => ({
                error: readableError(error, t("lock.couldNotLoadCheckoutSettings"))
              })
            )
          ]);
          if (catalogResult.products) {
            setProductsForActiveTenant(catalogResult.products, "owner");
          }
          if (activityResult.activity) {
            setActivityForActiveTenant(activityResult.activity);
          }
          setTaxRate(checkoutResult.settings?.taxRate ?? 0);
          setAccountNote(
            catalogResult.error || activityResult.error || checkoutResult.error || catalogSyncResult.failed
              ? t("lock.ownerLoadedSyncFailed", { message: catalogResult.error ?? activityResult.error ?? checkoutResult.error ?? catalogSyncResult.lastError ?? "" })
              : deviceBranch
                ? t("lock.ownerLoadedTerminalStays", { branch: deviceBranch.name })
                : t("lock.ownerLoadedRegister")
          );
        } else {
          setAccountNote(t("lock.ownerLoadedEnterPin"));
        }
        setOwnerPassword("");
        setPin("");
        if (restoreSession) {
          if (!unlockShopOwnerSession(result.client.id)) {
            clearRememberedOwnerWorkspace();
            setError(t("lock.shopCannotOpen"));
            return;
          }
          setAccountNote("");
        }
        return;
      }
      if (restoreSession) clearRememberedOwnerWorkspace();
      setAccountNote(result.error ?? result.skippedReason ?? "");
    } catch (error) {
      if (restoreSession) clearRememberedOwnerWorkspace();
      setError(readableError(error, t("lock.couldNotLoadAccount")));
    } finally {
      setLoadingAccount(false);
    }
  };

  const openOwnerWorkspace = () => {
    if (!activeClient || ownerAuthenticatedClientId !== activeClient.id) {
      setError(t("lock.signInOwnerForTools"));
      return;
    }

    if (!unlockShopOwnerSession(activeClient.id)) {
      setError(t("lock.shopCannotOpen"));
      return;
    }

    rememberOwnerWorkspace(activeClient.id);
    setStoreProfile(activeClient.businessName, draftCashierName);
    setError("");
  };

  const loadAdminAccount = async () => {
    if (!adminEmail.trim() || !adminPassword.trim()) {
      setError(t("lock.adminCredentialsRequired"));
      return;
    }

    setLoadingAccount(true);
    setError("");
    setAccountNote("");
    clearRememberedOwnerWorkspace();
    try {
      const result = await signInPlatformAdmin(adminEmail.trim(), adminPassword);
      if (!result.error && !result.skippedReason) {
        const clientsResult = await listPlatformClients();
        replaceClientsForSession(clientsResult.clients ?? []);
        unlockAdminSession();
        setAdminPassword("");
        return;
      }
      setAccountNote(result.error ?? result.skippedReason ?? "");
    } finally {
      setLoadingAccount(false);
    }
  };

  const branchFromSession = (session: CashierTerminalSession): Branch | undefined =>
    session.branchId && session.branchName
      ? {
          id: session.branchId,
          storeId: session.storeId,
          name: session.branchName,
          isActive: true,
          isDefault: false,
          createdAt: session.issuedAt ?? new Date().toISOString(),
          updatedAt: session.issuedAt ?? new Date().toISOString()
        }
      : undefined;

  // Put the terminal back on the session's branch without losing the cached
  // catalog for that branch (setBranches alone clears products on a branch
  // change, which would break offline restore after an upgrade refresh).
  const applySessionBranch = (session: CashierTerminalSession) => {
    const branch = branchFromSession(session);
    if (!branch) return;
    const cachedForBranch = usePOSStore
      .getState()
      .products.filter((product) => !product.branchId || product.branchId === branch.id);
    setBranches([branch], branch.id);
    if (cachedForBranch.length) {
      setProductsForActiveTenant(cachedForBranch, "cashier");
    }
  };

  const finishCashierRestore = (session: CashierTerminalSession, taxRate: number) => {
    if (!activeClient || !unlockVerifiedClientSession(activeClient.id, session.cashierId)) {
      return false;
    }
    // Unlocking resets checkout state; restore server/cached values after it.
    setTaxRate(taxRate);
    const restoredName = session.cashierName?.trim() || t("lock.cashier");
    setStoreProfile(activeClient.businessName, restoredName);
    setDraftCashierName(restoredName);
    markCashierTerminalSessionUnlocked();
    setPin("");
    return true;
  };

  // One-shot notice left by the expiry timer / revoked revalidation in App.
  useEffect(() => {
    const notice = consumeCashierSessionNotice();
    if (notice) {
      setError(t(notice === "expired" ? "lock.sessionExpired" : "lock.sessionRevoked"));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Cashier session persistence: a refresh/restart restores a valid,
  // unlocked, recently active cashier session without a PIN. Owner intent
  // takes precedence (checked first, and this waits while it loads), demo
  // mode is untouched, locked/idle sessions stay on the PIN screen, and
  // expired/revoked sessions are cleared with a notice. Offline, the
  // cached catalog is restored and App revalidates when back online.
  useEffect(() => {
    if (IS_DEMO_MODE || !isSupabaseConfigured || mode !== "client" || loadingAccount) return;
    // Owner intent wins outright: while it is present, and after an owner
    // restore attempt in this mount, never auto-open the cashier terminal.
    if (getRememberedOwnerWorkspace() || ownerRestoreStarted.current) return;
    if (ownerAuthenticatedClientId) return;
    const storeId = activeClient?.storeId;
    const inspection = inspectCashierTerminalSession(storeId);
    if (inspection.status === "none") return;
    if (inspection.status === "expired") {
      clearCashierTerminalSession();
      setLockedSession(undefined);
      setError(t("lock.sessionExpired"));
      return;
    }
    if (inspection.status === "invalid") {
      clearCashierTerminalSession();
      setLockedSession(undefined);
      setError(t("lock.sessionRevoked"));
      return;
    }
    const session = inspection.session;
    if (!storeId || !activeClient) return;
    const attemptKey = `${session.storeId}:${session.token}:${session.locked ? "locked" : "open"}`;
    if (cashierRestoreAttemptRef.current === attemptKey) return;

    if (isCashierSessionIdleLocked(session)) {
      cashierRestoreAttemptRef.current = attemptKey;
      const locked = session.locked ? session : (lockCashierTerminalSession() ?? { ...session, locked: true });
      applySessionBranch(locked);
      setLockedSession(locked);
      if (locked.cashierName) {
        setStoreProfile(activeClient.businessName, locked.cashierName);
        setDraftCashierName(locked.cashierName);
      }
      return;
    }

    if (!isCashierSessionRestoreEligible(session, storeId)) {
      // Missing branch/role context cannot be trusted for auto-restore;
      // clear it and let the cashier sign in with a PIN.
      cashierRestoreAttemptRef.current = attemptKey;
      clearCashierTerminalSession();
      setError(t("lock.sessionRevoked"));
      return;
    }

    const device = getCashierTerminalDevice(storeId);
    if (device?.deviceId && session.deviceId && device.deviceId !== session.deviceId) {
      cashierRestoreAttemptRef.current = attemptKey;
      clearCashierTerminalSession();
      setError(t("lock.sessionRevoked"));
      return;
    }

    cashierRestoreAttemptRef.current = attemptKey;
    const cachedTaxRate = usePOSStore.getState().taxRate;
    applySessionBranch(session);

    if (!navigator.onLine || usePOSStore.getState().forceOffline) {
      finishCashierRestore(session, cachedTaxRate);
      return;
    }

    setRestoringCashier(true);
    void (async () => {
      try {
        const [catalogResult, checkoutResult] = await Promise.all([
          listTerminalStoreProducts(storeId, session.token).catch(
            (error): Awaited<ReturnType<typeof listTerminalStoreProducts>> => ({
              error: readableError(error, t("lock.couldNotLoadCatalog"))
            })
          ),
          getStoreCheckoutSettings(storeId, session.token).catch(
            (error): Awaited<ReturnType<typeof getStoreCheckoutSettings>> => ({
              error: readableError(error, t("lock.couldNotLoadCheckoutSettings"))
            })
          )
        ]);
        const failure = catalogResult.error ?? checkoutResult.error;
        if (failure || !catalogResult.products || !checkoutResult.settings) {
          const kind = classifyTerminalSessionError(failure);
          if (kind === "revoked") {
            clearCashierTerminalSession();
            setLockedSession(undefined);
            setTaxRate(0);
            setError(t("lock.sessionRevoked"));
          } else if (kind === "offline" || !navigator.onLine) {
            finishCashierRestore(session, cachedTaxRate);
          } else {
            // Unknown server problem: keep the session, stay on PIN screen.
            setError(failure ?? t("lock.couldNotLoadCashierData"));
          }
          return;
        }
        // Never carry a broader owner Supabase session into a cashier
        // terminal, mirroring the PIN sign-in flow.
        clearRememberedOwnerWorkspace();
        const signOutResult = await signOutPlatformSession();
        if (signOutResult.error) {
          setError(t("lock.couldNotSecureSession", { message: signOutResult.error }));
          return;
        }
        setProductsForActiveTenant(catalogResult.products, "cashier");
        setOwnerAuthenticatedClientId("");
        finishCashierRestore(session, checkoutResult.settings.taxRate);
      } finally {
        setRestoringCashier(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeClient?.id, activeClient?.storeId, loadingAccount, mode, ownerAuthenticatedClientId]);

  useEffect(() => {
    if (mode !== "client" || !getRememberedOwnerWorkspace() || ownerRestoreStarted.current) return;
    ownerRestoreStarted.current = true;
    void loadClientOwnerAccount(true);
  }, []);

  // Logout is the explicit end of a cashier session: clear it (shift
  // context included) so another cashier can sign in. Lock, by contrast,
  // retains the session and only asks for the same PIN again.
  const logoutCashier = () => {
    clearCashierTerminalSession();
    // Logout hands the terminal over: a cart hidden by Lock is cleared,
    // never restored for the next cashier.
    clearLockedCart();
    setLockedSession(undefined);
    cashierRestoreAttemptRef.current = "";
    setPin("");
    setError("");
    setAccountNote("");
    void signOutPlatformSession();
  };

  // S4 lockout visibility: after a failed PIN, ask the server whether
  // this terminal is locked (and until when) or how many attempts remain.
  // Pre-migration the RPC is absent and this returns false, leaving the
  // existing generic error in place.
  const showPinLockStatus = async (storeId: string, deviceToken: string): Promise<boolean> => {
    const status = await getTerminalPinLockStatus(storeId, deviceToken).catch(() => undefined);
    if (!status) return false;
    if (status.lockedUntil && new Date(status.lockedUntil).getTime() > Date.now()) {
      setError(t("lock.pinLockedUntil", { time: formatDateTime(status.lockedUntil) }));
      return true;
    }
    if (status.failedAttempts > 0 && status.failedAttempts < 5) {
      setError(t("lock.pinAttemptsLeft", { count: 5 - status.failedAttempts }));
      return true;
    }
    return false;
  };

  const submit = async () => {
    setAccountNote("");

    if (mode === "client") {
      if (isSupabaseConfigured && !clientAccountLoaded) {
        if (ownerEmail.trim() && ownerPassword.trim()) {
          await loadClientOwnerAccount();
          return;
        }
        setShowOwnerLogin(true);
        setError(t("lock.loadAccountFirst"));
        return;
      }

      const clientId = activeClient?.id;
      if (isSupabaseConfigured && activeClient?.storeId && clientId) {
        if (!terminalDevice) {
          setShowOwnerLogin(true);
          setError(t("lock.deviceSetupFirst"));
          return;
        }

        if (!pin.trim()) {
          setError(t("lock.cashierPinRequired"));
          return;
        }

        setLoadingAccount(true);
        setError("");
        const previousSession = getCashierTerminalSession(activeClient.storeId);
        const lockedForCashier =
          lockedSession ?? (previousSession && isCashierSessionIdleLocked(previousSession) ? previousSession : undefined);
        // A failed catalog/sign-out step must not destroy a locked session
        // (and its shift context); put it back instead of clearing it.
        const restorePreviousSession = () => {
          if (previousSession) {
            saveCashierTerminalSession(previousSession);
          } else {
            clearCashierTerminalSession();
          }
        };
        try {
          const result = await verifyPlatformClientCashierPin(activeClient.storeId, pin, terminalDevice.token);
          if (result.valid && result.sessionToken && result.expiresAt) {
            if (!result.branchId || !result.branchName || !result.deviceId || !result.cashierRole) {
              restorePreviousSession();
              setError(t("lock.applyBranchMigration"));
              return;
            }
            if (lockedForCashier && !cashierSessionMatchesPinResult(lockedForCashier, result)) {
              // Locked terminal: only the same cashier reopens it. The
              // discarded server token is never stored, so it cannot be
              // used; switching cashier requires an explicit logout first.
              setPin("");
              setError(
                t("lock.lockedDifferentCashier", {
                  name: lockedForCashier.cashierName?.trim() || t("lock.cashier")
                })
              );
              return;
            }
            const verifiedCashierName = result.cashierName?.trim() || t("lock.cashier");
            const now = new Date().toISOString();
            const cashierBranch: Branch = {
              id: result.branchId,
              storeId: activeClient.storeId,
              name: result.branchName,
              isActive: true,
              isDefault: false,
              createdAt: now,
              updatedAt: now
            };
            setBranches([cashierBranch], cashierBranch.id);
            saveCashierTerminalSession({
              storeId: activeClient.storeId,
              token: result.sessionToken,
              expiresAt: result.expiresAt,
              cashierId: result.cashierId,
              cashierName: verifiedCashierName,
              cashierRole: result.cashierRole,
              branchId: result.branchId,
              branchName: result.branchName,
              deviceId: result.deviceId,
              terminalLabel: result.terminalLabel,
              issuedAt: now,
              locked: false,
              lastActivityAt: now,
              // Reopening a locked terminal (or re-signing-in as the same
              // cashier) keeps the open cash shift attached to the session.
              activeShiftId:
                previousSession &&
                previousSession.storeId === activeClient.storeId &&
                (!previousSession.cashierId || !result.cashierId || previousSession.cashierId === result.cashierId)
                  ? previousSession.activeShiftId
                  : undefined
            });

            // The owner signs in only to register this device. Clear that broader
            // Supabase session before loading the cashier-only catalog.
            clearRememberedOwnerWorkspace();
            const signOutResult = await signOutPlatformSession();
            if (signOutResult.error) {
              restorePreviousSession();
              setError(t("lock.couldNotSecureSession", { message: signOutResult.error }));
              return;
            }

            const [catalogResult, checkoutResult] = await Promise.all([
              listTerminalStoreProducts(activeClient.storeId, result.sessionToken),
              getStoreCheckoutSettings(activeClient.storeId, result.sessionToken)
            ]);
            if (catalogResult.error || !catalogResult.products || checkoutResult.error || !checkoutResult.settings) {
              restorePreviousSession();
              setTaxRate(0);
              setError(
                catalogResult.error ?? checkoutResult.error ?? t("lock.couldNotLoadCashierData")
              );
              return;
            }

            setProductsForActiveTenant(catalogResult.products, "cashier");
            setOwnerAuthenticatedClientId("");

            // A cashier terminal gets an expiring restricted session and catalog,
            // never the owner's browser session or its cost data.
            if (unlockVerifiedClientSession(clientId, result.cashierId)) {
              // Unlocking clears checkout state to prevent tenant leakage, so
              // restore the server-owned rate only after that reset.
              setTaxRate(checkoutResult.settings.taxRate);
              // The terminal identity comes from the PIN-backed staff profile,
              // never from free-form text entered at the lock screen.
              setStoreProfile(activeClient.businessName, verifiedCashierName);
              setDraftCashierName(verifiedCashierName);
              setLockedSession(undefined);
              cashierRestoreAttemptRef.current = "";
              setPin("");
              return;
            }
          }

          if (result.error?.includes("verify_cashier_pin") || result.error?.includes("get_terminal_catalog")) {
            setError(t("lock.applyMigration"));
          } else if (await showPinLockStatus(activeClient.storeId, terminalDevice.token)) {
            // Locked / attempts-left message set by showPinLockStatus.
          } else {
            if (result.error?.toLowerCase().includes("terminal device")) {
              clearCashierTerminalDevice(activeClient.storeId);
              setShowOwnerLogin(true);
            }
            setError(result.error ?? result.skippedReason ?? t("lock.invalidCashierPin"));
          }
          return;
        } finally {
          setLoadingAccount(false);
        }
      }

      const isValid = clientId ? unlockClientSession(clientId, pin) : false;
      if (isValid) {
        if (activeClient) {
          setStoreProfile(activeClient.businessName, draftCashierName);
        }
        setError("");
        return;
      }
      setError(t("lock.invalidCashierPin"));
      return;
    }

    if (isSupabaseConfigured) {
      if (adminEmail.trim() && adminPassword.trim()) {
        await loadAdminAccount();
        return;
      }
      setError(t("lock.adminCredentialsRequired"));
      return;
    }

    if (!IS_DEMO_MODE) {
      setError("Platform admin sign-in requires Supabase configuration.");
      return;
    }

    const isValid = unlockAdmin(pin);
    if (isValid) {
      setError("");
      return;
    }
    setError(t("lock.invalidAdminPin"));
  };

  return (
    <main className="lock-shell">
      <section className="lock-panel">
        <div className="lock-head">
        <div className="brand-lockup">
          <div className="brand-mark">
            <ReceiptText size={24} />
          </div>
          <div>
            <strong>NexaMint POS</strong>
            <span>{mode === "super_admin" ? t("lock.platformAdmin") : t("lock.clientTerminal")}</span>
          </div>
        </div>

        <LanguageToggle className="lock-language-toggle" />
        </div>

        <div className="lock-mode-switch">
          <button className={mode === "client" ? "active" : ""} type="button" onClick={() => setMode("client")}>
            <Building2 size={17} />
            {t("lock.client")}
          </button>
          <button
            className={mode === "super_admin" ? "active" : ""}
            type="button"
            onClick={() => setMode("super_admin")}
          >
            <ShieldCheck size={17} />
            {t("nav.platformAdmin")}
          </button>
        </div>

        {mode === "client" && (
          <>
            {IS_DEMO_MODE && (
              <label className="lock-field">
                <Building2 size={18} />
                <select value={activeClientId} onChange={(event) => setActiveClient(event.target.value)}>
                  {clients.map((client) => (
                    <option key={client.id} value={client.id} disabled={!canClientOpen(client)}>
                      {client.businessName}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {clientAccountLoaded && activeClient && (
              <p className="lock-shop-badge">
                <Building2 size={16} />
                {activeClient.businessName}
              </p>
            )}

            {restoringCashier && <p className="lock-demo">{t("lock.restoringCashierSession")}</p>}

            {lockedSession && (
              <>
                <p className="lock-shop-badge">
                  <LockKeyhole size={16} />
                  {t("lock.lockedAs", { name: lockedSession.cashierName?.trim() || t("lock.cashier") })}
                </p>
                <button className="account-load-button secondary" type="button" onClick={logoutCashier} disabled={loadingAccount}>
                  <LogOut size={17} />
                  {t("lock.logoutSwitchCashier")}
                </button>
              </>
            )}

            {clientAccountLoaded && terminalReady && (
              <label key={error || "pin"} className={`lock-field pin-first ${error ? "pin-shake" : ""}`}>
                <LockKeyhole size={18} />
                <input
                  value={pin}
                  onChange={(event) => setPin(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      submit();
                    }
                  }}
                  autoFocus
                  disabled={restoringCashier}
                  inputMode="numeric"
                  type="password"
                  placeholder={t("lock.cashierPin")}
                />
              </label>
            )}

            {clientAccountLoaded && terminalReady && !usesManagedCashierProfiles && (
              <label className="lock-field">
                <UserRound size={18} />
                <input
                  value={draftCashierName}
                  onChange={(event) => setDraftCashierName(event.target.value)}
                  placeholder={t("lock.cashierName")}
                />
              </label>
            )}

            {isSupabaseConfigured && clientAccountLoaded && terminalReady && (
              <button
                className="account-load-button secondary"
                type="button"
                onClick={() => {
                  clearRememberedOwnerWorkspace();
                  setShowOwnerLogin((current) => !current);
                  setOwnerAuthenticatedClientId("");
                  setError("");
                  setAccountNote("");
                }}
              >
                <Building2 size={17} />
                {showOwnerLogin ? t("lock.hideShopAccount") : t("lock.changeShopAccount")}
              </button>
            )}

            {isSupabaseConfigured && clientAccountLoaded && terminalReady && ownerAuthenticatedClientId !== activeClient?.id && (
              <button
                className="account-load-button secondary"
                type="button"
                onClick={() => void loadClientOwnerAccount(true)}
                disabled={loadingAccount}
              >
                <ShieldCheck size={17} />
                {loadingAccount ? t("lock.restoringOwnerSession") : t("lock.continueAsOwner")}
              </button>
            )}

            {isSupabaseConfigured && clientAccountLoaded && !terminalReady && (
              <p className="lock-demo">{t("lock.ownerSetupNeeded")}</p>
            )}

            {isSupabaseConfigured && ownerAuthenticatedClientId === activeClient?.id && (
              <button className="account-load-button" type="button" onClick={openOwnerWorkspace}>
                <ShieldCheck size={17} />
                {t("lock.openOwnerWorkspace")}
              </button>
            )}

            {isSupabaseConfigured && (!clientAccountLoaded || showOwnerLogin) && (
              <section className="lock-owner-section" aria-label={t("lock.continueAsOwner")}>
                <strong className="lock-section-title">{t("lock.continueAsOwner")}</strong>
                <label className="lock-field">
                  <UserRound size={18} />
                  <input
                    value={ownerEmail}
                    onChange={(event) => {
                      setOwnerEmail(event.target.value);
                      setLoadedClientId("");
                    }}
                    placeholder={t("lock.ownerEmail")}
                  />
                </label>

                <label className="lock-field">
                  <LockKeyhole size={18} />
                  <input
                    value={ownerPassword}
                    onChange={(event) => setOwnerPassword(event.target.value)}
                    placeholder={t("lock.passwordPlaceholder")}
                    type={showOwnerPassword ? "text" : "password"}
                    autoComplete="current-password"
                  />
                  <button
                    className="lock-password-toggle"
                    type="button"
                    onClick={() => setShowOwnerPassword((current) => !current)}
                    aria-label={showOwnerPassword ? t("lock.hidePassword") : t("lock.showPassword")}
                    title={showOwnerPassword ? t("lock.hidePassword") : t("lock.showPassword")}
                  >
                    {showOwnerPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                </label>

                <button
                  className="account-load-button"
                  type="button"
                  onClick={() => void loadClientOwnerAccount()}
                  disabled={loadingAccount}
                >
                  <Building2 size={17} />
                  {loadingAccount ? t("lock.loadingAccount") : t("lock.loadShopAccount")}
                </button>
              </section>
            )}

            {isSupabaseConfigured && ownerAuthenticatedClientId === activeClient?.id && !terminalReady && (
              <section className="terminal-registration" aria-label={t("lock.registerTerminal")}>
                <strong>{t("lock.registerTerminal")}</strong>
                <span>{t("lock.registerTerminalHint")}</span>
                <label className="lock-field">
                  <Building2 size={18} />
                  <select
                    value={terminalBranchId}
                    onChange={(event) => setTerminalBranchId(event.target.value)}
                    disabled={loadingAccount}
                  >
                    {branches.filter((branch) => branch.isActive).map((branch) => (
                      <option key={branch.id} value={branch.id}>
                        {branch.name}{branch.code ? ` (${branch.code})` : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="lock-field">
                  <ReceiptText size={18} />
                  <input
                    value={terminalLabel}
                    onChange={(event) => setTerminalLabel(event.target.value)}
                    maxLength={120}
                    placeholder={t("lock.terminalName")}
                    disabled={loadingAccount}
                  />
                </label>
                <button className="account-load-button" type="button" onClick={() => void registerTerminalForBranch()} disabled={loadingAccount}>
                  <ReceiptText size={17} />
                  {loadingAccount ? t("lock.registeringTerminal") : t("lock.registerTerminal")}
                </button>
              </section>
            )}

            {isSupabaseConfigured && terminalReady && terminalDevice?.branchName && (
              <p className="lock-terminal-branch">
                <ReceiptText size={16} />
                {t("lock.terminalAssignedTo", { branch: terminalDevice.branchName })}
              </p>
            )}
          </>
        )}

        {mode === "super_admin" && (
          <section className="lock-owner-section" aria-label={t("lock.platformAdmin")}>
            <label className="lock-field">
              <UserRound size={18} />
              <input
                value={adminEmail}
                onChange={(event) => setAdminEmail(event.target.value)}
                placeholder={t("lock.adminEmail")}
              />
            </label>

            <label className="lock-field">
              <LockKeyhole size={18} />
              <input
                value={adminPassword}
                onChange={(event) => setAdminPassword(event.target.value)}
                placeholder={t("lock.passwordPlaceholder")}
                type={showAdminPassword ? "text" : "password"}
                autoComplete="current-password"
              />
              <button
                className="lock-password-toggle"
                type="button"
                onClick={() => setShowAdminPassword((current) => !current)}
                aria-label={showAdminPassword ? t("lock.hidePassword") : t("lock.showPassword")}
                title={showAdminPassword ? t("lock.hidePassword") : t("lock.showPassword")}
              >
                {showAdminPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </label>

            <button className="account-load-button" type="button" onClick={loadAdminAccount} disabled={loadingAccount}>
              <ShieldCheck size={17} />
              {loadingAccount ? t("lock.signingIn") : t("lock.signInAdmin")}
            </button>
          </section>
        )}

        {mode === "super_admin" && IS_DEMO_MODE && (
          <label className="lock-field">
            <LockKeyhole size={18} />
            <input
              value={pin}
              onChange={(event) => setPin(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  submit();
                }
              }}
              inputMode="numeric"
              type="password"
              placeholder={t("lock.adminPin")}
            />
          </label>
        )}

        <button className="unlock-button" type="button" onClick={submit} disabled={loadingAccount || restoringCashier}>
          {mode === "super_admin" ? t("lock.openAdmin") : t("lock.openTerminal")}
        </button>

        {mode === "client" && activeClient && !canClientOpen(activeClient) && (
          <p className="lock-error">{t("lock.clientInactive")}</p>
        )}
        {accountNote && <p className="lock-demo">{accountNote}</p>}
        {error && <p className="lock-error">{error}</p>}
        {IS_DEMO_MODE && (
          <p className="lock-demo">
            Demo mode — local data only, never use for a real shop.{" "}
            {mode === "super_admin"
              ? demoAdminPin
                ? `Admin PIN: ${demoAdminPin}`
                : ""
              : activeClient?.cashierPin
                ? `Client PIN: ${activeClient.cashierPin}`
                : ""}
          </p>
        )}
      </section>
    </main>
  );
}
