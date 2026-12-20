import { useLiveRefresh } from "../hooks/useLiveRefresh";
import { KeyRound, Monitor, Pencil, Plus, ShieldCheck, UserRound, UserX, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { isSupabaseUuid } from "../services/catalogService";
import {
  listCashierProfiles,
  listCashierTerminalDevices,
  revokeCashierTerminalDevice,
  saveCashierProfile,
  unlockCashierTerminalPinLock
} from "../services/staffService";
import { useT } from "../i18n/language";
import { pinPolicyErrorKey } from "../lib/pinPolicy";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import type { CashierProfile, CashierRole, CashierTerminalDevice } from "../types/pos";
import { formatDateTime } from "../utils/currency";

function initialForm(branchIds: string[] = []) {
  return { id: "", name: "", role: "cashier" as CashierRole, pin: "", isActive: true, branchIds };
}

export function StaffManager() {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const activeClient = clients.find((client) => client.id === activeClientId);
  const storeId = activeClient?.storeId ?? "";
  const branches = usePOSStore((state) => state.branches);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const activeBranches = branches.filter((branch) => branch.isActive);
  const [profiles, setProfiles] = useState<CashierProfile[]>([]);
  const [devices, setDevices] = useState<CashierTerminalDevice[]>([]);
  const [form, setForm] = useState(() => initialForm(activeBranchId ? [activeBranchId] : []));
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!isSupabaseConfigured || !isSupabaseUuid(storeId)) {
      return;
    }
    setLoading(true);
    try {
      const [profileResult, deviceResult] = await Promise.all([
        listCashierProfiles(storeId),
        listCashierTerminalDevices(storeId)
      ]);
      if (profileResult.profiles) {
        setProfiles(profileResult.profiles);
        setNote("");
      } else {
        setNote(profileResult.error ?? profileResult.skippedReason ?? "Could not load staff profiles.");
      }
      if (deviceResult.devices) {
        setDevices(deviceResult.devices);
      } else if (!profileResult.error) {
        setNote(deviceResult.error ?? deviceResult.skippedReason ?? "Could not load terminal devices.");
      }
    } finally {
      setLoading(false);
    }
  }, [storeId]);

    // Cross-device: pick up other devices' changes without manual refresh.
  useLiveRefresh(refresh, { intervalMs: 30000, runImmediately: false });

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!form.id && !form.branchIds.length && activeBranchId) {
      setForm((current) => ({ ...current, branchIds: [activeBranchId] }));
    }
  }, [activeBranchId, form.branchIds.length, form.id]);

  const editProfile = (profile: CashierProfile) => {
    setForm({
      id: profile.id,
      name: profile.name,
      role: profile.role,
      pin: "",
      isActive: profile.isActive,
      branchIds: profile.branchIds
    });
    setNote("Leave the PIN blank to keep it unchanged.");
  };

  const submit = async () => {
    if (!form.name.trim()) {
      setNote("Staff name is required.");
      return;
    }
    if (!form.id && form.pin.trim().length < 4) {
      setNote("A new staff profile needs a PIN with at least four characters.");
      return;
    }
    if (form.pin.trim()) {
      const pinError = pinPolicyErrorKey(form.pin);
      if (pinError) {
        setNote(t(pinError));
        return;
      }
    }
    if (!form.branchIds.length) {
      setNote("Choose at least one branch for this staff PIN.");
      return;
    }
    if (!isSupabaseConfigured || !isSupabaseUuid(storeId)) {
      setNote("Connect this shop to Supabase before creating staff PINs.");
      return;
    }

    setLoading(true);
    try {
      const result = await saveCashierProfile(storeId, form);
      if (result.profile) {
        setForm(initialForm(activeBranchId ? [activeBranchId] : []));
        setNote(`${result.profile.name} ${form.id ? "updated" : "created"}.`);
        await refresh();
      } else if (result.error?.includes("DUPLICATE_STAFF_PIN")) {
        // S2: server rejects a PIN shared with another active staff
        // member; show the translated explanation, not the raw marker.
        setNote(t("staff.duplicatePin"));
      } else {
        setNote(result.error ?? result.skippedReason ?? "Could not save the cashier profile.");
      }
    } finally {
      setLoading(false);
    }
  };

  const revokeDevice = async (device: CashierTerminalDevice) => {
    if (!window.confirm(`Revoke ${device.label}? Cashiers on this device will need an owner to set it up again.`)) {
      return;
    }

    setLoading(true);
    try {
      const result = await revokeCashierTerminalDevice(storeId, device.id);
      if (result.device) {
        setNote(`${result.device.label} has been revoked.`);
        await refresh();
      } else {
        setNote(result.error ?? result.skippedReason ?? "Could not revoke this terminal.");
      }
    } finally {
      setLoading(false);
    }
  };

  const unlockDevice = async (device: CashierTerminalDevice) => {
    setLoading(true);
    try {
      const result = await unlockCashierTerminalPinLock(storeId, device.id);
      if (result.device) {
        setNote(t("staff.terminalUnlocked", { label: result.device.label }));
        await refresh();
      } else {
        setNote(result.error ?? result.skippedReason ?? "Could not unlock this terminal.");
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="staff-manager-shell">
      <article className="staff-manager-card">
        <header>
          <div>
            <ShieldCheck size={20} />
            <strong>Staff terminal access</strong>
          </div>
          <span>Only the shop owner manages staff. PINs are hashed and never shown again.</span>
        </header>

        {!isSupabaseConfigured || !isSupabaseUuid(storeId) ? (
          <p className="empty-note">Connect this shop to Supabase to create auditable cashier and manager PIN profiles.</p>
        ) : (
          <>
            {!loading && !profiles.some((profile) => profile.role === "manager" && profile.isActive) && (
              <p className="staff-security-note">
                Create at least one active manager PIN. Managers approve discounts and process returns; every sale is
                completed from a named staff terminal and cash shift.
              </p>
            )}
            <div className="staff-form-grid">
              <label>
                <UserRound size={17} />
                <input
                  value={form.name}
                  onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                  placeholder="Staff name"
                />
              </label>
              <label>
                <ShieldCheck size={17} />
                <select
                  value={form.role}
                  onChange={(event) => setForm((current) => ({ ...current, role: event.target.value as CashierRole }))}
                >
                  <option value="cashier">Cashier</option>
                  <option value="manager">Manager</option>
                </select>
              </label>
              <label>
                <KeyRound size={17} />
                <input
                  value={form.pin}
                  onChange={(event) => setForm((current) => ({ ...current, pin: event.target.value }))}
                  inputMode="numeric"
                  type="password"
                  placeholder={form.id ? "New PIN (optional)" : "Staff PIN"}
                />
              </label>
              <label className="staff-active-toggle">
                <input
                  checked={form.isActive}
                  onChange={(event) => setForm((current) => ({ ...current, isActive: event.target.checked }))}
                  type="checkbox"
                />
                Active profile
              </label>
            </div>

            <fieldset className="staff-branch-access">
              <legend>Branch access</legend>
              <p>A staff PIN works only on terminals registered at one of these branches.</p>
              <div>
                {activeBranches.map((branch) => (
                  <label key={branch.id}>
                    <input
                      checked={form.branchIds.includes(branch.id)}
                      type="checkbox"
                      onChange={(event) =>
                        setForm((current) => ({
                          ...current,
                          branchIds: event.target.checked
                            ? [...new Set([...current.branchIds, branch.id])]
                            : current.branchIds.filter((id) => id !== branch.id)
                        }))
                      }
                    />
                    <span>{branch.name}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <div className="staff-form-actions">
              <button type="button" onClick={() => void submit()} disabled={loading}>
                {form.id ? <Pencil size={17} /> : <Plus size={17} />}
                {form.id ? "Save profile" : form.role === "manager" ? "Create manager" : "Create cashier"}
              </button>
              {form.id && (
                <button
                  className="secondary"
                  type="button"
                  onClick={() => setForm(initialForm(activeBranchId ? [activeBranchId] : []))}
                  disabled={loading}
                >
                  Cancel edit
                </button>
              )}
            </div>

            <div className="staff-profile-list">
              {profiles.map((profile) => (
                <article key={profile.id} className={!profile.isActive ? "inactive" : ""}>
                  <div>
                    <strong>{profile.name}</strong>
                    <span>{profile.role === "manager" ? "Manager" : "Cashier"}</span>
                    <em>{profile.branchNames.length ? profile.branchNames.join(" · ") : "No branch access"}</em>
                    <small>{profile.lastUsedAt ? `Last terminal sign-in ${formatDateTime(profile.lastUsedAt)}` : "Not signed in yet"}</small>
                  </div>
                  <div className="staff-profile-actions">
                    <span className={profile.isActive ? "status-chip" : "status-chip muted"}>
                      {profile.isActive ? "Active" : "Disabled"}
                    </span>
                    <button type="button" onClick={() => editProfile(profile)} title={`Edit ${profile.name}`}>
                      {profile.isActive ? <Pencil size={16} /> : <UserX size={16} />}
                    </button>
                  </div>
                </article>
              ))}
              {!loading && !profiles.length && <p className="empty-note">No staff profiles yet.</p>}
            </div>

            <section className="terminal-device-list" aria-label="Registered terminals">
              <header>
                <div>
                  <Monitor size={19} />
                  <strong>Registered terminals</strong>
                </div>
                <span>Revoke a lost or replaced device after its cash shift is closed.</span>
              </header>
              {devices.map((device) => (
                <article key={device.id} className={!device.isActive ? "inactive" : ""}>
                  <div>
                    <strong>{device.label}</strong>
                    <em>{device.branchName ?? "Main branch"}</em>
                    {device.pinLockedUntil && new Date(device.pinLockedUntil).getTime() > Date.now() && (
                      <small className="terminal-locked-note">
                        {t("staff.terminalLockedUntil", { time: formatDateTime(device.pinLockedUntil) })}
                      </small>
                    )}
                    <small>
                      {device.isActive
                        ? device.lastUsedAt
                          ? `Last cashier PIN sign-in ${formatDateTime(device.lastUsedAt)}`
                          : `Registered ${formatDateTime(device.createdAt)}`
                        : `Revoked ${device.revokedAt ? formatDateTime(device.revokedAt) : ""}`}
                    </small>
                  </div>
                  <div className="terminal-device-actions">
                    <span className={device.isActive ? "status-chip" : "status-chip muted"}>
                      {device.isActive ? "Active" : "Revoked"}
                    </span>
                    {device.isActive &&
                      device.pinLockedUntil &&
                      new Date(device.pinLockedUntil).getTime() > Date.now() && (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => void unlockDevice(device)}
                          disabled={loading}
                        >
                          {t("staff.unlockTerminal")}
                        </button>
                      )}
                    {device.isActive && (
                      <button
                        type="button"
                        onClick={() => void revokeDevice(device)}
                        title={`Revoke ${device.label}`}
                        disabled={loading}
                      >
                        <X size={16} />
                      </button>
                    )}
                  </div>
                </article>
              ))}
              {!loading && !devices.length && <p className="empty-note">No registered terminals yet.</p>}
            </section>
          </>
        )}
        {note && <p className="admin-provision-note">{note}</p>}
      </article>
    </section>
  );
}
