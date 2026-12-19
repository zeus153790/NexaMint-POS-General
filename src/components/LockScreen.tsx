import { useEffect, useRef, useState } from "react";
import { Building2, LockKeyhole, ReceiptText, ShieldCheck, UserRound } from "lucide-react";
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
  clearCashierTerminalSession,
  clearCashierTerminalDevice,
  getCashierTerminalDevice,
  saveCashierTerminalDevice,
  saveCashierTerminalSession
} from "../services/terminalSession";
import { canClientOpen, usePOSStore } from "../stores/posStore";
import type { Branch, SessionRole } from "../types/pos";

type LockMode = Extract<SessionRole, "client" | "super_admin">;

function readableError(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function LockScreen() {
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
  const [accountNote, setAccountNote] = useState("");
  const [loadingAccount, setLoadingAccount] = useState(false);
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
      setError("Sign in with the shop owner account before registering this terminal.");
      return;
    }

    const selectedBranch =
      branches.find((branch) => branch.id === terminalBranchId && branch.isActive) ??
      branches.find((branch) => branch.id === activeBranchId && branch.isActive) ??
      branches.find((branch) => branch.isDefault && branch.isActive) ??
      branches.find((branch) => branch.isActive);
    if (!selectedBranch) {
      setError("Load the shop branches before registering this terminal.");
      return;
    }

    setLoadingAccount(true);
    setError("");
    try {
      const result = await registerCashierTerminalDevice(activeClient.storeId, terminalLabel, selectedBranch.id);
      if (!result.deviceToken || !result.branchId) {
        setError(result.error ?? result.skippedReason ?? "Could not secure this terminal.");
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
      setAccountNote(`${result.terminalLabel ?? "This terminal"} is secured for ${result.branchName ?? selectedBranch.name}.`);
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
      setError("Owner email and password are required.");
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
          setError("The signed-in account does not match the owner workspace remembered in this tab.");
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
              error: readableError(error, "Could not load shop branches.")
            })
          );
          if (branchResult.error || !branchResult.branches?.length) {
            setAccountNote(
              `Owner account loaded, but branch setup is unavailable: ${branchResult.error ?? "Apply the latest Supabase security migration."}`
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
            setAccountNote("Owner account loaded, but this shop has no active branch. Restore or create a branch first.");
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
            lastError: readableError(error, "Offline catalog queue is unavailable.")
          }));
          const [catalogResult, activityResult, checkoutResult] = await Promise.all([
            listStoreProducts(result.client.storeId, selectedBranch.id).catch(
              (error): Awaited<ReturnType<typeof listStoreProducts>> => ({
                error: readableError(error, "Could not load the product catalog.")
              })
            ),
            listStoreActivity(result.client.storeId, selectedBranch.id).catch(
              (error): Awaited<ReturnType<typeof listStoreActivity>> => ({
                error: readableError(error, "Could not load shop activity.")
              })
            ),
            getStoreCheckoutSettings(result.client.storeId).catch(
              (error): Awaited<ReturnType<typeof getStoreCheckoutSettings>> => ({
                error: readableError(error, "Could not load checkout settings.")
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
              ? `Owner account loaded. Data sync failed: ${catalogResult.error ?? activityResult.error ?? checkoutResult.error ?? catalogSyncResult.lastError}`
              : deviceBranch
                ? `Owner account loaded. This terminal remains assigned to ${deviceBranch.name}.`
                : "Owner account loaded. Choose a branch and register this terminal before cashier PIN sign-in."
          );
        } else {
          setAccountNote("Owner account loaded. Enter cashier PIN to open terminal.");
        }
        setOwnerPassword("");
        setPin("");
        if (restoreSession) {
          if (!unlockShopOwnerSession(result.client.id)) {
            clearRememberedOwnerWorkspace();
            setError("This shop cannot be opened. Check its active subscription status.");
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
      setError(readableError(error, "Could not load the shop account. Try again."));
    } finally {
      setLoadingAccount(false);
    }
  };

  const openOwnerWorkspace = () => {
    if (!activeClient || ownerAuthenticatedClientId !== activeClient.id) {
      setError("Sign in with the shop owner's account to open management tools.");
      return;
    }

    if (!unlockShopOwnerSession(activeClient.id)) {
      setError("This shop cannot be opened. Check its active subscription status.");
      return;
    }

    rememberOwnerWorkspace(activeClient.id);
    setStoreProfile(activeClient.businessName, draftCashierName);
    setError("");
  };

  const loadAdminAccount = async () => {
    if (!adminEmail.trim() || !adminPassword.trim()) {
      setError("Admin email and password are required.");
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

  useEffect(() => {
    if (mode !== "client" || !getRememberedOwnerWorkspace() || ownerRestoreStarted.current) return;
    ownerRestoreStarted.current = true;
    void loadClientOwnerAccount(true);
  }, []);

  const submit = async () => {
    setAccountNote("");

    if (mode === "client") {
      if (isSupabaseConfigured && !clientAccountLoaded) {
        if (ownerEmail.trim() && ownerPassword.trim()) {
          await loadClientOwnerAccount();
          return;
        }
        setShowOwnerLogin(true);
        setError("Load the provisioned shop account once, then cashier PIN can open this terminal.");
        return;
      }

      const clientId = activeClient?.id;
      if (isSupabaseConfigured && activeClient?.storeId && clientId) {
        if (!terminalDevice) {
          setShowOwnerLogin(true);
          setError("This device needs one shop-owner setup before cashiers can use its PIN.");
          return;
        }

        if (!pin.trim()) {
          setError("Cashier PIN is required.");
          return;
        }

        setLoadingAccount(true);
        setError("");
        try {
          const result = await verifyPlatformClientCashierPin(activeClient.storeId, pin, terminalDevice.token);
          if (result.valid && result.sessionToken && result.expiresAt) {
            if (!result.branchId || !result.branchName || !result.deviceId || !result.cashierRole) {
              clearCashierTerminalSession();
              setError("Apply the latest Supabase branch security migration before opening this terminal.");
              return;
            }
            const verifiedCashierName = result.cashierName?.trim() || "Cashier";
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
              terminalLabel: result.terminalLabel
            });

            // The owner signs in only to register this device. Clear that broader
            // Supabase session before loading the cashier-only catalog.
            clearRememberedOwnerWorkspace();
            const signOutResult = await signOutPlatformSession();
            if (signOutResult.error) {
              clearCashierTerminalSession();
              setError(`Could not secure the cashier session: ${signOutResult.error}`);
              return;
            }

            const [catalogResult, checkoutResult] = await Promise.all([
              listTerminalStoreProducts(activeClient.storeId, result.sessionToken),
              getStoreCheckoutSettings(activeClient.storeId, result.sessionToken)
            ]);
            if (catalogResult.error || !catalogResult.products || checkoutResult.error || !checkoutResult.settings) {
              clearCashierTerminalSession();
              setTaxRate(0);
              setError(
                catalogResult.error ??
                  checkoutResult.error ??
                  "Could not load the cashier catalog and checkout settings. Try again."
              );
              return;
            }

            setProductsForActiveTenant(catalogResult.products, "cashier");
            setOwnerAuthenticatedClientId("");

            // A cashier terminal gets an expiring restricted session and catalog,
            // never the owner's browser session or its cost data.
            if (unlockVerifiedClientSession(clientId)) {
              // Unlocking clears checkout state to prevent tenant leakage, so
              // restore the server-owned rate only after that reset.
              setTaxRate(checkoutResult.settings.taxRate);
              // The terminal identity comes from the PIN-backed staff profile,
              // never from free-form text entered at the lock screen.
              setStoreProfile(activeClient.businessName, verifiedCashierName);
              setDraftCashierName(verifiedCashierName);
              setPin("");
              return;
            }
          }

          if (result.error?.includes("verify_cashier_pin") || result.error?.includes("get_terminal_catalog")) {
            setError("Apply the latest Supabase security migration before opening this shop terminal.");
          } else {
            if (result.error?.toLowerCase().includes("terminal device")) {
              clearCashierTerminalDevice(activeClient.storeId);
              setShowOwnerLogin(true);
            }
            setError(result.error ?? result.skippedReason ?? "Invalid cashier PIN");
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
      setError("Invalid cashier PIN");
      return;
    }

    if (isSupabaseConfigured) {
      if (adminEmail.trim() && adminPassword.trim()) {
        await loadAdminAccount();
        return;
      }
      setError("Admin email and password are required.");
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
    setError("Invalid admin PIN");
  };

  return (
    <main className="lock-shell">
      <section className="lock-panel">
        <div className="brand-lockup">
          <div className="brand-mark">
            <ReceiptText size={24} />
          </div>
          <div>
            <strong>NexaMint POS</strong>
            <span>{mode === "super_admin" ? "Platform admin" : "Client terminal"}</span>
          </div>
        </div>

        <div className="lock-mode-switch">
          <button className={mode === "client" ? "active" : ""} type="button" onClick={() => setMode("client")}>
            <Building2 size={17} />
            Client
          </button>
          <button
            className={mode === "super_admin" ? "active" : ""}
            type="button"
            onClick={() => setMode("super_admin")}
          >
            <ShieldCheck size={17} />
            Platform Admin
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

            {clientAccountLoaded && terminalReady && (
              <label className="lock-field pin-first">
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
                  inputMode="numeric"
                  type="password"
                  placeholder="Cashier PIN"
                />
              </label>
            )}

            {clientAccountLoaded && terminalReady && !usesManagedCashierProfiles && (
              <label className="lock-field">
                <UserRound size={18} />
                <input
                  value={draftCashierName}
                  onChange={(event) => setDraftCashierName(event.target.value)}
                  placeholder="Cashier name"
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
                {showOwnerLogin ? "Hide shop account" : "Change shop account"}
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
                {loadingAccount ? "Restoring owner session" : "Continue as shop owner"}
              </button>
            )}

            {isSupabaseConfigured && clientAccountLoaded && !terminalReady && (
              <p className="lock-demo">A shop owner must set up this device once before cashier PIN sign-in.</p>
            )}

            {isSupabaseConfigured && ownerAuthenticatedClientId === activeClient?.id && (
              <button className="account-load-button" type="button" onClick={openOwnerWorkspace}>
                <ShieldCheck size={17} />
                Open owner workspace
              </button>
            )}

            {isSupabaseConfigured && (!clientAccountLoaded || showOwnerLogin) && (
              <>
                <label className="lock-field">
                  <UserRound size={18} />
                  <input
                    value={ownerEmail}
                    onChange={(event) => {
                      setOwnerEmail(event.target.value);
                      setLoadedClientId("");
                    }}
                    placeholder="Owner email for setup"
                  />
                </label>

                <label className="lock-field">
                  <LockKeyhole size={18} />
                  <input
                    value={ownerPassword}
                    onChange={(event) => setOwnerPassword(event.target.value)}
                    placeholder="Owner account password"
                    type="password"
                  />
                </label>

                <button
                  className="account-load-button"
                  type="button"
                  onClick={() => void loadClientOwnerAccount()}
                  disabled={loadingAccount}
                >
                  <Building2 size={17} />
                  {loadingAccount ? "Loading account" : "Load shop account"}
                </button>
              </>
            )}

            {isSupabaseConfigured && ownerAuthenticatedClientId === activeClient?.id && !terminalReady && (
              <section className="terminal-registration" aria-label="Register terminal branch">
                <strong>Register this terminal</strong>
                <span>Cashier and manager PINs will work only at the selected branch.</span>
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
                    placeholder="Terminal name"
                    disabled={loadingAccount}
                  />
                </label>
                <button className="account-load-button" type="button" onClick={() => void registerTerminalForBranch()} disabled={loadingAccount}>
                  <ReceiptText size={17} />
                  {loadingAccount ? "Registering terminal" : "Register terminal"}
                </button>
              </section>
            )}

            {isSupabaseConfigured && terminalReady && terminalDevice?.branchName && (
              <p className="lock-terminal-branch">
                <ReceiptText size={16} />
                This terminal is assigned to {terminalDevice.branchName}.
              </p>
            )}
          </>
        )}

        {mode === "super_admin" && (
          <>
            <label className="lock-field">
              <UserRound size={18} />
              <input
                value={adminEmail}
                onChange={(event) => setAdminEmail(event.target.value)}
                placeholder="Platform admin email"
              />
            </label>

            <label className="lock-field">
              <LockKeyhole size={18} />
              <input
                value={adminPassword}
                onChange={(event) => setAdminPassword(event.target.value)}
                placeholder="Platform admin password"
                type="password"
              />
            </label>

            <button className="account-load-button" type="button" onClick={loadAdminAccount} disabled={loadingAccount}>
              <ShieldCheck size={17} />
              {loadingAccount ? "Signing in" : "Sign in admin account"}
            </button>
          </>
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
              placeholder="Platform admin PIN"
            />
          </label>
        )}

        <button className="unlock-button" type="button" onClick={submit} disabled={loadingAccount}>
          {mode === "super_admin" ? "Open admin" : "Open terminal"}
        </button>

        {mode === "client" && activeClient && !canClientOpen(activeClient) && (
          <p className="lock-error">This client is inactive or the trial has ended.</p>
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
