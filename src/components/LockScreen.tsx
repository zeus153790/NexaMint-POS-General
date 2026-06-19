import { useEffect, useState } from "react";
import { Building2, LockKeyhole, ReceiptText, ShieldCheck, UserRound } from "lucide-react";
import {
  listPlatformClients,
  signInPlatformAdmin,
  signInPlatformClientOwner
} from "../services/platformClientService";
import { listStoreProducts } from "../services/catalogService";
import { isSupabaseConfigured } from "../services/supabase";
import { canClientOpen, usePOSStore } from "../stores/posStore";
import type { SessionRole } from "../types/pos";

export function LockScreen() {
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [mode, setMode] = useState<SessionRole>("client");
  const cashierName = usePOSStore((state) => state.cashierName);
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const replaceClientsForSession = usePOSStore((state) => state.replaceClientsForSession);
  const setProductsForActiveTenant = usePOSStore((state) => state.setProductsForActiveTenant);
  const setActiveClient = usePOSStore((state) => state.setActiveClient);
  const setStoreProfile = usePOSStore((state) => state.setStoreProfile);
  const unlockClientSession = usePOSStore((state) => state.unlockClientSession);
  const unlockAdmin = usePOSStore((state) => state.unlockAdmin);
  const unlockAdminSession = usePOSStore((state) => state.unlockAdminSession);

  const [draftCashierName, setDraftCashierName] = useState(cashierName);
  const [ownerEmail, setOwnerEmail] = useState("");
  const [ownerPassword, setOwnerPassword] = useState("");
  const [adminEmail, setAdminEmail] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [accountNote, setAccountNote] = useState("");
  const [loadingAccount, setLoadingAccount] = useState(false);
  const [loadedClientId, setLoadedClientId] = useState("");
  const activeClient = clients.find((client) => client.id === activeClientId) ?? clients[0];
  const rememberedProvisionedClient = Boolean(isSupabaseConfigured && activeClientId && activeClient?.storeId);
  const [showOwnerLogin, setShowOwnerLogin] = useState(!rememberedProvisionedClient);
  const clientAccountLoaded = Boolean(
    !isSupabaseConfigured ||
      (loadedClientId && activeClient?.id === loadedClientId) ||
      rememberedProvisionedClient
  );

  useEffect(() => {
    if (mode === "client" && rememberedProvisionedClient && activeClient?.id) {
      setLoadedClientId(activeClient.id);
      setShowOwnerLogin(false);
    }
  }, [activeClient?.id, mode, rememberedProvisionedClient]);

  const loadClientOwnerAccount = async () => {
    if (!ownerEmail.trim() || !ownerPassword.trim()) {
      setError("Owner email and password are required.");
      return;
    }

    setLoadingAccount(true);
    setError("");
    setAccountNote("");
    try {
      const result = await signInPlatformClientOwner(ownerEmail.trim(), ownerPassword);
      if (result.client) {
        replaceClientsForSession([result.client]);
        setLoadedClientId(result.client.id);
        setShowOwnerLogin(false);
        setStoreProfile(result.client.businessName, draftCashierName);
        if (result.client.storeId) {
          const catalogResult = await listStoreProducts(result.client.storeId);
          if (catalogResult.products) {
            setProductsForActiveTenant(catalogResult.products);
          }
          setAccountNote(
            catalogResult.error
              ? `Owner account loaded. Product sync failed: ${catalogResult.error}`
              : "Owner account loaded. Enter cashier PIN to open terminal."
          );
        } else {
          setAccountNote("Owner account loaded. Enter cashier PIN to open terminal.");
        }
        setOwnerPassword("");
        setPin("");
        return;
      }
      setAccountNote(result.error ?? result.skippedReason ?? "");
    } finally {
      setLoadingAccount(false);
    }
  };

  const loadAdminAccount = async () => {
    if (!adminEmail.trim() || !adminPassword.trim()) {
      setError("Admin email and password are required.");
      return;
    }

    setLoadingAccount(true);
    setError("");
    setAccountNote("");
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
            <span>{mode === "super_admin" ? "Owner admin" : "Client terminal"}</span>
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
            Owner Admin
          </button>
        </div>

        {mode === "client" && (
          <>
            {!isSupabaseConfigured && (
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

            {clientAccountLoaded && (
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

            {clientAccountLoaded && (
              <label className="lock-field">
                <UserRound size={18} />
                <input
                  value={draftCashierName}
                  onChange={(event) => setDraftCashierName(event.target.value)}
                  placeholder="Cashier name"
                />
              </label>
            )}

            {isSupabaseConfigured && clientAccountLoaded && (
              <button
                className="account-load-button secondary"
                type="button"
                onClick={() => {
                  setShowOwnerLogin((current) => !current);
                  setError("");
                  setAccountNote("");
                }}
              >
                <Building2 size={17} />
                {showOwnerLogin ? "Hide shop account" : "Change shop account"}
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
                  onClick={loadClientOwnerAccount}
                  disabled={loadingAccount}
                >
                  <Building2 size={17} />
                  {loadingAccount ? "Loading account" : "Load shop account"}
                </button>
              </>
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
                placeholder="Admin email for Supabase"
              />
            </label>

            <label className="lock-field">
              <LockKeyhole size={18} />
              <input
                value={adminPassword}
                onChange={(event) => setAdminPassword(event.target.value)}
                placeholder="Admin account password"
                type="password"
              />
            </label>

            <button className="account-load-button" type="button" onClick={loadAdminAccount} disabled={loadingAccount}>
              <ShieldCheck size={17} />
              {loadingAccount ? "Signing in" : "Sign in admin account"}
            </button>
          </>
        )}

        {mode === "super_admin" && !isSupabaseConfigured && (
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
              placeholder="Owner admin PIN"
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
        {!isSupabaseConfigured && (
          <p className="lock-demo">
            {mode === "super_admin" ? "Admin PIN: 9999" : `Client PIN: ${activeClient?.cashierPin ?? "1234"}`}
          </p>
        )}
      </section>
    </main>
  );
}
