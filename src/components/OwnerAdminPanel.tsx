import { useMemo, useState, type CSSProperties } from "react";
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
import { shopPresets } from "../data/presets";
import {
  listPlatformClients,
  provisionPlatformClient,
  updatePlatformClientModules,
  updatePlatformClientStatus
} from "../services/platformClientService";
import { usePOSStore } from "../stores/posStore";
import { POS_MODULES, type ClientAccount, type PosModule } from "../types/pos";
import { formatMoney } from "../utils/currency";

interface OwnerAdminPanelProps {
  onOpenClient: () => void;
}

const moduleNames: Record<PosModule, string> = {
  manual_sales: "Manual Sales",
  camera_scan: "Camera Scan",
  hardware_scan: "Hardware Scanner",
  companion_scanner: "Phone Scanner",
  variants: "Variants",
  batch_expiry: "Batch / Expiry",
  serial_warranty: "Serial / Warranty",
  counters: "Counters",
  loyalty: "Loyalty",
  suppliers: "Suppliers",
  promotions: "Promotions",
  reports: "Reports",
  multi_branch: "Multi-Branch",
  browser_print: "Browser Print",
  escpos_print: "ESC/POS Print"
};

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
    modules: preset.modules,
    monthlyPrice: 70000,
    setupFee: 200000,
    trialDays: 30,
    cashierPin: "1234",
    ownerPassword: "",
    notes: ""
  };
}

export function OwnerAdminPanel({ onOpenClient }: OwnerAdminPanelProps) {
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const createClient = usePOSStore((state) => state.createClient);
  const mergeClients = usePOSStore((state) => state.mergeClients);
  const setActiveClient = usePOSStore((state) => state.setActiveClient);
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
      return;
    }
    const client = createClient(form);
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

  const refreshClients = async () => {
    setSyncing(true);
    try {
      const result = await listPlatformClients();
      if (result.clients) {
        mergeClients(result.clients);
        setProvisionNote(`Loaded ${result.clients.length} Supabase clients.`);
      } else {
        setProvisionNote(result.error ?? result.skippedReason ?? "No remote clients loaded.");
      }
    } finally {
      setSyncing(false);
    }
  };

  const toggleClientModule = async (client: ClientAccount, module: PosModule) => {
    const nextModules = client.modules.includes(module)
      ? client.modules.filter((item) => item !== module)
      : [...client.modules, module];
    updateClientModules(client.id, nextModules);
    const result = await updatePlatformClientModules(client, nextModules);
    if (result.error || result.skippedReason) {
      setProvisionNote(result.error ?? result.skippedReason ?? "");
    } else {
      setProvisionNote("Client modules updated in Supabase.");
    }
  };

  const toggleActive = async (client: ClientAccount) => {
    const nextActive = !client.isActive;
    toggleClientActive(client.id);
    const result = await updatePlatformClientStatus(client, nextActive);
    if (result.error || result.skippedReason) {
      setProvisionNote(result.error ?? result.skippedReason ?? "");
    } else {
      setProvisionNote(`${client.businessName} ${nextActive ? "activated" : "deactivated"} in Supabase.`);
    }
  };

  const openClient = (clientId: string) => {
    setActiveClient(clientId);
    onOpenClient();
  };

  return (
    <section className="owner-admin-shell">
      <div className="owner-admin-hero">
        <div>
          <p>Owner Admin</p>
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
                    modules: nextPreset.modules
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
                placeholder="Cashier PIN"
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
            {POS_MODULES.map((module) => (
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

          <button className="admin-primary" type="button" onClick={submitClient}>
            Create client from {preset.name}
          </button>
          {provisionNote && <p className="admin-provision-note">{provisionNote}</p>}
        </article>

        <article className="owner-panel client-list-panel">
          <header>
            <Store size={20} />
            <strong>Clients</strong>
            <button className="owner-mini-action" type="button" onClick={refreshClients} disabled={syncing}>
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
                <em>{client.modules.length} modules · {client.plan}</em>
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
              {POS_MODULES.map((module) => (
                <button
                  key={module}
                  className={selectedClient.modules.includes(module) ? "active" : ""}
                  type="button"
                  onClick={() => toggleClientModule(selectedClient, module)}
                >
                  {moduleNames[module]}
                </button>
              ))}
            </div>

            <div className="selected-client-actions">
              <button type="button" onClick={() => openClient(selectedClient.id)}>
                <Store size={18} />
                Open POS
              </button>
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
