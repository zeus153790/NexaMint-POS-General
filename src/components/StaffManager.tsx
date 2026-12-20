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
import { localizeServiceError } from "../utils/serviceErrors";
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
        setNote(localizeServiceError(t, profileResult.error ?? profileResult.skippedReason) ?? t("settings.couldNotLoadStaffProfiles"));
      }
      if (deviceResult.devices) {
        setDevices(deviceResult.devices);
      } else if (!profileResult.error) {
        setNote(localizeServiceError(t, deviceResult.error ?? deviceResult.skippedReason) ?? t("settings.couldNotLoadTerminalDevices"));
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
    setNote(t("settings.leaveThePinBlankToKeep"));
  };

  const submit = async () => {
    if (!form.name.trim()) {
      setNote(t("settings.staffNameIsRequired"));
      return;
    }
    if (!form.id && form.pin.trim().length < 4) {
      setNote(t("settings.aNewStaffProfileNeedsA"));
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
      setNote(t("settings.chooseAtLeastOneBranchFor"));
      return;
    }
    if (!isSupabaseConfigured || !isSupabaseUuid(storeId)) {
      setNote(t("settings.connectThisShopToSupabaseBefore9"));
      return;
    }

    setLoading(true);
    try {
      const result = await saveCashierProfile(storeId, form);
      if (result.profile) {
        setForm(initialForm(activeBranchId ? [activeBranchId] : []));
        setNote(t(form.id ? "settings.profileUpdated" : "settings.profileCreated", { name: result.profile.name }));
        await refresh();
      } else if (result.error?.includes("DUPLICATE_STAFF_PIN")) {
        // S2: server rejects a PIN shared with another active staff
        // member; show the translated explanation, not the raw marker.
        setNote(t("staff.duplicatePin"));
      } else {
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotSaveTheCashierProfile"));
      }
    } finally {
      setLoading(false);
    }
  };

  const revokeDevice = async (device: CashierTerminalDevice) => {
    if (!window.confirm(t("settings.revokeConfirm", { name: device.label }))) {
      return;
    }

    setLoading(true);
    try {
      const result = await revokeCashierTerminalDevice(storeId, device.id);
      if (result.device) {
        setNote(t("settings.deviceRevoked", { name: result.device.label }));
        await refresh();
      } else {
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotRevokeThisTerminal"));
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
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotUnlockThisTerminal"));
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
            <strong>{t("settings.staffTerminalAccess")}</strong>
          </div>
          <span>{t("settings.onlyTheShopOwnerManagesStaff")}</span>
        </header>

        {!isSupabaseConfigured || !isSupabaseUuid(storeId) ? (
          <p className="empty-note">{t("settings.connectThisShopToSupabaseTo2")}</p>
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
                  placeholder={t("settings.staffName")}
                />
              </label>
              <label>
                <ShieldCheck size={17} />
                <select
                  value={form.role}
                  onChange={(event) => setForm((current) => ({ ...current, role: event.target.value as CashierRole }))}
                >
                  <option value="cashier">{t("settings.cashier")}</option>
                  <option value="manager">{t("settings.manager")}</option>
                </select>
              </label>
              <label>
                <KeyRound size={17} />
                <input
                  value={form.pin}
                  onChange={(event) => setForm((current) => ({ ...current, pin: event.target.value }))}
                  inputMode="numeric"
                  type="password"
                  placeholder={form.id ? t("settings.newPinOptional") : t("settings.staffPin")}
                />
              </label>
              <label className="staff-active-toggle">
                <input
                  checked={form.isActive}
                  onChange={(event) => setForm((current) => ({ ...current, isActive: event.target.checked }))}
                  type="checkbox"
                />
                {t("settings.activeProfile")}
              </label>
            </div>

            <fieldset className="staff-branch-access">
              <legend>{t("settings.branchAccess")}</legend>
              <p>{t("settings.aStaffPinWorksOnlyOn")}</p>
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
                {form.id ? t("settings.saveProfile") : form.role === "manager" ? t("settings.createManager") : t("settings.createCashier")}
              </button>
              {form.id && (
                <button
                  className="secondary"
                  type="button"
                  onClick={() => setForm(initialForm(activeBranchId ? [activeBranchId] : []))}
                  disabled={loading}
                >
                  {t("settings.cancelEdit")}
                </button>
              )}
            </div>

            <div className="staff-profile-list">
              {profiles.map((profile) => (
                <article key={profile.id} className={!profile.isActive ? "inactive" : ""}>
                  <div>
                    <strong>{profile.name}</strong>
                    <span>{profile.role === "manager" ? t("settings.manager") : t("settings.cashier")}</span>
                    <em>{profile.branchNames.length ? profile.branchNames.join(" · ") : t("settings.noBranchAccess")}</em>
                    <small>{profile.lastUsedAt ? t("settings.lastSignIn", { time: formatDateTime(profile.lastUsedAt) }) : t("settings.notSignedInYet")}</small>
                  </div>
                  <div className="staff-profile-actions">
                    <span className={profile.isActive ? "status-chip" : "status-chip muted"}>
                      {profile.isActive ? t("settings.active") : t("settings.disabled")}
                    </span>
                    <button type="button" onClick={() => editProfile(profile)} title={`Edit ${profile.name}`}>
                      {profile.isActive ? <Pencil size={16} /> : <UserX size={16} />}
                    </button>
                  </div>
                </article>
              ))}
              {!loading && !profiles.length && <p className="empty-note">{t("settings.noStaffProfilesYet")}</p>}
            </div>

            <section className="terminal-device-list" aria-label={t("settings.registeredTerminals")}>
              <header>
                <div>
                  <Monitor size={19} />
                  <strong>{t("settings.registeredTerminals")}</strong>
                </div>
                <span>{t("settings.revokeALostOrReplacedDevice")}</span>
              </header>
              {devices.map((device) => (
                <article key={device.id} className={!device.isActive ? "inactive" : ""}>
                  <div>
                    <strong>{device.label}</strong>
                    <em>{device.branchName ?? t("settings.mainBranch2")}</em>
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
                      {device.isActive ? t("settings.active") : t("settings.revoked")}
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
              {!loading && !devices.length && <p className="empty-note">{t("settings.noRegisteredTerminalsYet")}</p>}
            </section>
          </>
        )}
        {note && <p className="admin-provision-note">{note}</p>}
      </article>
    </section>
  );
}
