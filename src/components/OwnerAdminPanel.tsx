import { useCallback, useMemo, useState, type CSSProperties } from "react";
import { useLiveRefresh } from "../hooks/useLiveRefresh";
import {
  BadgeDollarSign,
  Building2,
  CheckCircle2,
  CircleOff,
  LayoutGrid,
  Plus,
  Power,
  RefreshCw,
  ShieldCheck,
  Store,
  UserRound
} from "lucide-react";
import { SELLABLE_POS_MODULES, supportedModules } from "../data/capabilities";
import { moduleNames } from "../data/moduleLabels";
import { shopPresets, supportedPresetModules } from "../data/presets";
import { isSupabaseConfigured } from "../services/supabase";
import {
  listPlatformClients,
  provisionPlatformClient,
  updatePlatformClientModules,
  updatePlatformClientStatus
} from "../services/platformClientService";
import { usePOSStore } from "../stores/posStore";
import { useT } from "../i18n/language";
import type { ClientAccount, PosModule } from "../types/pos";
import { formatMoney } from "../utils/currency";
import { BillingPanel } from "./BillingPanel";
import { PLAN_MODULES, planAllowsModule } from "../utils/pricing";
import { isWeakPin } from "../lib/pinPolicy";

function daysLeft(value: string) {
  const diff = new Date(value).getTime() - Date.now();
  return Math.max(0, Math.ceil(diff / 86400000));
}

function createInitialForm() {
  const preset = shopPresets[0];
  return {
    businessName: "",
    ownerName: "",
    ownerEmail: "",
    plan: "starter" as ClientAccount["plan"],
    presetId: preset.id,
    modules: supportedPresetModules(preset),
    monthlyPrice: 70000,
    setupFee: 200000,
    trialDays: 30,
    cashierPin: "",
    ownerPassword: "",
    notes: ""
  };
}

export function OwnerAdminPanel() {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const createClient = usePOSStore((state) => state.createClient);
  const mergeClients = usePOSStore((state) => state.mergeClients);
  const updateClientModules = usePOSStore((state) => state.updateClientModules);
  const updateClientProvisioning = usePOSStore((state) => state.updateClientProvisioning);
  const toggleClientActive = usePOSStore((state) => state.toggleClientActive);
  const [form, setForm] = useState(createInitialForm);
  const [provisionNote, setProvisionNote] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [selectedClientId, setSelectedClientId] = useState(activeClientId);
  const selectedClient = clients.find((client) => client.id === selectedClientId) ?? clients[0];

  const activeClients = clients.filter((client) => client.isActive).length;
  const totalMrr = clients
    .filter((client) => client.isActive)
    .reduce((sum, client) => sum + client.monthlyPrice, 0);
  const trialClients = clients.filter((client) => daysLeft(client.trialEndsAt) > 0).length;

  const preset = useMemo(
    () => shopPresets.find((item) => item.id === form.presetId) ?? shopPresets[0],
    [form.presetId]
  );

  const submitClient = async () => {
    if (!form.businessName.trim() || !form.ownerEmail.trim()) {
      setProvisionNote("Business name and owner email are required.");
      return;
    }
    if (!/^\d{4,12}$/.test(form.cashierPin.trim())) {
      setProvisionNote("Cashier PIN must be 4 to 12 digits.");
      return;
    }
    if (isWeakPin(form.cashierPin)) {
      setProvisionNote("That cashier PIN is too easy to guess (like 1234 or 1111). Choose a less obvious PIN.");
      return;
    }
    if (form.ownerPassword && form.ownerPassword.length < 12) {
      setProvisionNote("Owner account password must have at least twelve characters.");
      return;
    }
    if (isSupabaseConfigured && !form.ownerPassword) {
      setProvisionNote("Enter an owner account password to provision this shop in Supabase.");
      return;
    }
    const client = createClient({ ...form, modules: supportedModules(form.modules) });
    setSelectedClientId(client.id);
    setProvisionNote("Client saved locally.");

    if (form.ownerPassword.trim()) {
      updateClientProvisioning(client.id, {
        storeId: client.storeId,
        authUserId: client.authUserId,
        provisionStatus: "pending",
        provisionError: undefined
      });
      const result = await provisionPlatformClient(form);
      if (result.client) {
        mergeClients([result.client]);
        setSelectedClientId(result.client.id);
        setProvisionNote("Client provisioned in Supabase.");
      } else if (result.error) {
        updateClientProvisioning(client.id, {
          storeId: client.storeId,
          authUserId: client.authUserId,
          provisionStatus: "failed",
          provisionError: result.error
        });
        setProvisionNote(result.error);
      } else {
        updateClientProvisioning(client.id, {
          storeId: client.storeId,
          authUserId: client.authUserId,
          provisionStatus: "local",
          provisionError: undefined
        });
        setProvisionNote(result.skippedReason ?? "Client saved locally only.");
      }
    }

    setForm(createInitialForm());
  };

  const toggleFormModule = (module: PosModule) => {
    setForm((current) => ({
      ...current,
      modules: current.modules.includes(module)
        ? current.modules.filter((item) => item !== module)
        : [...current.modules, module]
    }));
  };

  const refreshClients = useCallback(async (silent = false) => {
    if (!silent) setSyncing(true);
    try {
      const result = await listPlatformClients();
      if (result.clients) {
        mergeClients(result.clients);
        if (!silent) setProvisionNote(`Loaded ${result.clients.length} Supabase clients.`);
      } else if (!silent) {
        setProvisionNote(result.error ?? result.skippedReason ?? "No remote clients loaded.");
      }
    } finally {
      if (!silent) setSyncing(false);
    }
  }, [mergeClients]);

  // Module licensing / trial / client status changes from another admin
  // device appear within a minute.
  useLiveRefresh(useCallback(() => refreshClients(true), [refreshClients]), { intervalMs: 60000, runImmediately: false });

  const toggleClientModule = async (client: ClientAccount, module: PosModule) => {
    const previousModules = client.modules;
    const nextModules = client.modules.includes(module)
      ? client.modules.filter((item) => item !== module)
      : [...client.modules, module];
    updateClientModules(client.id, nextModules);
    const result = await updatePlatformClientModules(client, nextModules);
    if (result.error || result.skippedReason) {
      // Roll the optimistic toggle back: UI must never show modules the
      // server did not accept.
      updateClientModules(client.id, previousModules);
      setProvisionNote(
        result.error
          ? t("platform.modulesRolledBack", { message: result.error })
          : result.skippedReason ?? ""
      );
    } else {
      setProvisionNote("Client modules updated in Supabase.");
    }
  };

  const applyPlanModules = async (client: ClientAccount) => {
    const previousModules = client.modules;
    const nextModules = supportedModules(PLAN_MODULES[client.plan] as PosModule[]);
    updateClientModules(client.id, nextModules);
    const result = await updatePlatformClientModules(client, nextModules);
    if (result.error || result.skippedReason) {
      updateClientModules(client.id, previousModules);
      setProvisionNote(result.error ?? result.skippedReason ?? "");
    } else {
      setProvisionNote(t("billing.planModulesApplied", { plan: client.plan }));
    }
  };

  const toggleActive = async (client: ClientAccount) => {
    const nextActive = !client.isActive;
    toggleClientActive(client.id);
    const result = await updatePlatformClientStatus(client, nextActive);
    if (result.error || result.skippedReason) {
      toggleClientActive(client.id);
      setProvisionNote(result.error ?? result.skippedReason ?? "");
    } else {
      setProvisionNote(`${client.businessName} ${nextActive ? "activated" : "deactivated"} in Supabase.`);
    }
  };

  return (
    <section className="owner-admin-shell">
      <div className="owner-admin-hero">
        <div>
          <p>Platform Admin</p>
          <h2>Create clients and control their POS modules.</h2>
        </div>
        <div className="owner-kpis">
          <div>
            <Store size={20} />
            <span>Clients</span>
            <strong>{clients.length}</strong>
          </div>
          <div>
            <CheckCircle2 size={20} />
            <span>Active</span>
            <strong>{activeClients}</strong>
          </div>
          <div>
            <BadgeDollarSign size={20} />
            <span>MRR</span>
            <strong>{formatMoney(totalMrr)}</strong>
          </div>
          <div>
            <ShieldCheck size={20} />
            <span>Trial</span>
            <strong>{trialClients}</strong>
          </div>
        </div>
      </div>

      <div className="owner-admin-grid">
        <article className="owner-panel create-client-panel">
          <header>
            <Plus size={20} />
            <strong>Create client</strong>
          </header>

          <div className="client-form-grid">
            <label>
              <Building2 size={17} />
              <input
                value={form.businessName}
                onChange={(event) => setForm((current) => ({ ...current, businessName: event.target.value }))}
                placeholder="Business name"
              />
            </label>
            <label>
              <UserRound size={17} />
              <input
                value={form.ownerName}
                onChange={(event) => setForm((current) => ({ ...current, ownerName: event.target.value }))}
                placeholder="Owner name"
              />
            </label>
            <label>
              <UserRound size={17} />
              <input
                value={form.ownerEmail}
                onChange={(event) => setForm((current) => ({ ...current, ownerEmail: event.target.value }))}
                placeholder="Owner email"
              />
            </label>
            <label>
              <ShieldCheck size={17} />
              <select
                value={form.presetId}
                onChange={(event) => {
                  const nextPreset = shopPresets.find((item) => item.id === event.target.value) ?? shopPresets[0];
                  setForm((current) => ({
                    ...current,
                    presetId: nextPreset.id,
                    modules: supportedPresetModules(nextPreset)
                  }));
                }}
              >
                {shopPresets.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <LayoutGrid size={17} />
              <select
                value={form.plan}
                onChange={(event) =>
                  setForm((current) => ({ ...current, plan: event.target.value as ClientAccount["plan"] }))
                }
              >
                <option value="starter">Starter</option>
                <option value="growth">Growth</option>
                <option value="pro">Pro</option>
                <option value="enterprise">Enterprise</option>
              </select>
            </label>
            <label>
              <BadgeDollarSign size={17} />
              <input
                inputMode="numeric"
                value={form.monthlyPrice}
                onChange={(event) =>
                  setForm((current) => ({ ...current, monthlyPrice: Number(event.target.value) || 0 }))
                }
                placeholder="Monthly price"
              />
            </label>
            <label>
              <BadgeDollarSign size={17} />
              <input
                inputMode="numeric"
                value={form.setupFee}
                onChange={(event) =>
                  setForm((current) => ({ ...current, setupFee: Number(event.target.value) || 0 }))
                }
                placeholder="Setup fee"
              />
            </label>
            <label>
              <ShieldCheck size={17} />
              <input
                inputMode="numeric"
                value={form.trialDays}
                onChange={(event) =>
                  setForm((current) => ({ ...current, trialDays: Number(event.target.value) || 0 }))
                }
                placeholder="Trial days"
              />
            </label>
            <label>
              <ShieldCheck size={17} />
              <input
                inputMode="numeric"
                value={form.cashierPin}
                onChange={(event) => setForm((current) => ({ ...current, cashierPin: event.target.value }))}
                placeholder="Initial cashier PIN (4-12 digits)"
              />
            </label>
            <label>
              <ShieldCheck size={17} />
              <input
                value={form.ownerPassword}
                onChange={(event) => setForm((current) => ({ ...current, ownerPassword: event.target.value }))}
                placeholder="Owner account password"
                type="password"
              />
            </label>
          </div>

          <div className="admin-module-grid">
            {SELLABLE_POS_MODULES.map((module) => (
              <button
                key={module}
                className={form.modules.includes(module) ? "active" : ""}
                type="button"
                onClick={() => toggleFormModule(module)}
              >
                {moduleNames[module]}
              </button>
            ))}
          </div>

          <p className="admin-provision-note">
            This package includes only verified retail workflows. Advanced inventory, loyalty, supplier, branch, and
            companion-scanner tools are kept off until their end-to-end releases are ready.
          </p>

          <button className="admin-primary" type="button" onClick={submitClient}>
            Create client from {preset.name}
          </button>
          {provisionNote && <p className="admin-provision-note">{provisionNote}</p>}
        </article>

        <article className="owner-panel client-list-panel">
          <header>
            <Store size={20} />
            <strong>Clients</strong>
            <button className="owner-mini-action" type="button" onClick={() => void refreshClients()} disabled={syncing}>
              <RefreshCw size={16} />
              {syncing ? "Syncing" : "Refresh"}
            </button>
          </header>

          <div className="client-card-list">
            {clients.map((client) => (
              <button
                key={client.id}
                className={`client-card ${selectedClient?.id === client.id ? "active" : ""} ${
                  client.isActive ? "" : "inactive"
                }`}
                type="button"
                onClick={() => setSelectedClientId(client.id)}
              >
                <span className="client-dot" style={{ "--client-color": client.counters[0]?.accent ?? "#0f766e" } as CSSProperties} />
                <strong>{client.businessName}</strong>
                <small>{client.ownerEmail}</small>
                <em>{supportedModules(client.modules).length} verified modules · {client.plan}</em>
                <span className={`client-provision ${client.provisionStatus ?? "local"}`}>
                  {client.provisionStatus ?? "local"}
                </span>
              </button>
            ))}
          </div>
        </article>

        {selectedClient && (
          <article className="owner-panel selected-client-panel">
            <header>
              <Store size={20} />
              <strong>{selectedClient.businessName}</strong>
              <span className={selectedClient.isActive ? "admin-status active" : "admin-status inactive"}>
                {selectedClient.isActive ? "Active" : "Inactive"}
              </span>
            </header>

            <div className="selected-client-meta">
              <div>
                <span>Owner</span>
                <strong>{selectedClient.ownerName || selectedClient.businessName}</strong>
              </div>
              <div>
                <span>Trial left</span>
                <strong>{daysLeft(selectedClient.trialEndsAt)} days</strong>
              </div>
              <div>
                <span>Monthly</span>
                <strong>{formatMoney(selectedClient.monthlyPrice)}</strong>
              </div>
              <div>
                <span>Setup</span>
                <strong>{formatMoney(selectedClient.setupFee)}</strong>
              </div>
              <div>
                <span>Provision</span>
                <strong>{selectedClient.provisionStatus ?? "local"}</strong>
              </div>
            </div>

            {selectedClient.provisionError && (
              <p className="admin-provision-note error">{selectedClient.provisionError}</p>
            )}

            <div className="admin-module-grid compact">
              {SELLABLE_POS_MODULES.map((module) => {
                const inPlan = planAllowsModule(selectedClient.plan, module);
                const enabled = selectedClient.modules.includes(module);
                return (
                  <button
                    key={module}
                    className={enabled ? "active" : ""}
                    type="button"
                    disabled={!inPlan && !enabled}
                    title={!inPlan ? t("billing.moduleNotInPlan", { plan: selectedClient.plan }) : undefined}
                    onClick={() => toggleClientModule(selectedClient, module)}
                  >
                    {moduleNames[module]}
                  </button>
                );
              })}
            </div>

            <div className="customer-form-actions">
              <button className="form-secondary-action" type="button" onClick={() => void applyPlanModules(selectedClient)}>
                {t("billing.applyPlanModules")} ({selectedClient.plan})
              </button>
            </div>
            <BillingPanel client={selectedClient} onChanged={() => void refreshClients(true)} />
            <div className="selected-client-actions">
              <button type="button" onClick={() => toggleActive(selectedClient)}>
                {selectedClient.isActive ? <CircleOff size={18} /> : <Power size={18} />}
                {selectedClient.isActive ? "Deactivate" : "Activate"}
              </button>
            </div>
          </article>
        )}
      </div>
    </section>
  );
}
