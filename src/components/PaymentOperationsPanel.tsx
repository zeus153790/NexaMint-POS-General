import { useLiveRefresh } from "../hooks/useLiveRefresh";
import { Archive, CheckCircle2, Pencil, Plus, RefreshCw, Save, WalletCards, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isSupabaseUuid } from "../services/catalogService";
import {
  getWalletReconciliation,
  listStorePaymentAccounts,
  retireStorePaymentAccount,
  saveStorePaymentAccount,
  saveWalletReconciliation
} from "../services/myanmarRetailService";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import type { DigitalPaymentMethod, StorePaymentAccount, WalletReconciliation } from "../types/pos";
import { formatMoney, yangonBusinessDate } from "../utils/currency";
import { parseActualAmount } from "../utils/cashCount";
import { useT } from "../i18n/language";

const paymentMethodOptions: Array<{ id: DigitalPaymentMethod; label: string }> = [
  { id: "mmqr", label: "MMQR" },
  { id: "kbzpay", label: "KBZPay" },
  { id: "wavepay", label: "WavePay" },
  { id: "aya_pay", label: "AYA Pay" },
  { id: "cb_pay", label: "CB Pay" },
  { id: "bank_transfer", label: "Bank transfer" }
];

function emptyAccountForm(branchId = "") {
  return {
    id: "",
    branchId,
    method: "mmqr" as DigitalPaymentMethod,
    label: "",
    accountReference: "",
    qrPayload: "",
    isDefault: false,
    isActive: true
  };
}

function accountForm(account: StorePaymentAccount) {
  return {
    id: account.id,
    branchId: account.branchId ?? "",
    method: account.method,
    label: account.label,
    accountReference: account.accountReference ?? "",
    qrPayload: account.qrPayload ?? "",
    isDefault: account.isDefault,
    isActive: account.isActive
  };
}

export function PaymentOperationsPanel() {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const branches = usePOSStore((state) => state.branches);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const activeClient = useMemo(
    () => clients.find((client) => client.id === activeClientId),
    [activeClientId, clients]
  );
  const storeId = activeClient?.storeId ?? "";
  const activeBranches = useMemo(() => branches.filter((branch) => branch.isActive), [branches]);
  const defaultBranchId = activeBranches.some((branch) => branch.id === activeBranchId)
    ? activeBranchId
    : activeBranches[0]?.id ?? "";
  const remoteStore = isSupabaseConfigured && isSupabaseUuid(storeId);
  const [accounts, setAccounts] = useState<StorePaymentAccount[]>([]);
  const [form, setForm] = useState(() => emptyAccountForm());
  const [businessDate, setBusinessDate] = useState(yangonBusinessDate);
  const [reconciliationBranchId, setReconciliationBranchId] = useState("");
  const [reconciliations, setReconciliations] = useState<WalletReconciliation[]>([]);
  const [actualAmounts, setActualAmounts] = useState<Record<string, string>>({});
  const [reconciliationNotes, setReconciliationNotes] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);

  const refreshAccounts = useCallback(async () => {
    if (!remoteStore) {
      setAccounts([]);
      return;
    }
    const result = await listStorePaymentAccounts(storeId);
    if (result.paymentAccounts) {
      setAccounts(result.paymentAccounts);
    } else {
      setNote(result.error ?? result.skippedReason ?? "Could not load payment accounts.");
    }
  }, [remoteStore, storeId]);

  const refreshReconciliation = useCallback(async () => {
    const branchId = reconciliationBranchId || defaultBranchId;
    if (!remoteStore || !isSupabaseUuid(branchId) || !businessDate) {
      setReconciliations([]);
      return;
    }

    const result = await getWalletReconciliation(storeId, branchId, businessDate);
    if (!result.reconciliations) {
      setNote(result.error ?? result.skippedReason ?? "Could not load daily wallet totals.");
      return;
    }

    setReconciliations(result.reconciliations);
    setActualAmounts(
      Object.fromEntries(
        result.reconciliations.map((row) => [row.paymentAccountId, row.actualAmount === undefined ? "" : String(row.actualAmount)])
      )
    );
    setReconciliationNotes(Object.fromEntries(result.reconciliations.map((row) => [row.paymentAccountId, row.note ?? ""])));
  }, [businessDate, defaultBranchId, reconciliationBranchId, remoteStore, storeId]);

  const refresh = useCallback(async () => {
    if (!remoteStore) {
      return;
    }
    setLoading(true);
    setNote("");
    try {
      await Promise.all([refreshAccounts(), refreshReconciliation()]);
    } finally {
      setLoading(false);
    }
  }, [refreshAccounts, refreshReconciliation, remoteStore]);

    // Cross-device: pick up other devices' changes without manual refresh.
  useLiveRefresh(refresh, { intervalMs: 45000, runImmediately: false });

  useEffect(() => {
    if (!reconciliationBranchId && defaultBranchId) {
      setReconciliationBranchId(defaultBranchId);
    }
  }, [defaultBranchId, reconciliationBranchId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const saveAccount = async () => {
    if (!form.label.trim()) {
      setNote("A merchant account label is required.");
      return;
    }
    if (!remoteStore) {
      setNote("Connect this shop to Supabase before saving merchant payment accounts.");
      return;
    }

    setLoading(true);
    setNote("");
    try {
      const result = await saveStorePaymentAccount(storeId, form);
      if (result.error || result.skippedReason) {
        setNote(result.error ?? result.skippedReason ?? "Could not save the merchant account.");
        return;
      }
      setForm(emptyAccountForm());
      await refresh();
      setNote("Merchant payment account saved. Cashier terminals will receive it after their next checkout opens.");
    } finally {
      setLoading(false);
    }
  };

  const retireAccount = async (account: StorePaymentAccount) => {
    if (!window.confirm(`Retire ${account.label}? Past sale receipts and closeouts will remain unchanged.`)) {
      return;
    }

    setLoading(true);
    try {
      const result = await retireStorePaymentAccount(storeId, account.id);
      if (result.error || result.skippedReason) {
        setNote(result.error ?? result.skippedReason ?? "Could not retire the merchant account.");
        return;
      }
      if (form.id === account.id) {
        setForm(emptyAccountForm());
      }
      await refresh();
      setNote(`${account.label} was retired. It cannot be selected for new sales.`);
    } finally {
      setLoading(false);
    }
  };

  const saveReconciliation = async (row: WalletReconciliation) => {
    const branchId = reconciliationBranchId || defaultBranchId;
    // Blank-actual guard: empty means "not counted", never zero. An
    // explicit 0 is accepted only when the owner typed it.
    const actualAmount = parseActualAmount(actualAmounts[row.paymentAccountId]);
    if (actualAmount === undefined) {
      setNote(t("closeout.actualRequired", { label: row.label }));
      return;
    }

    setLoading(true);
    setNote("");
    try {
      const result = await saveWalletReconciliation(
        storeId,
        branchId,
        row.paymentAccountId,
        businessDate,
        actualAmount,
        reconciliationNotes[row.paymentAccountId]
      );
      if (result.error || result.skippedReason) {
        setNote(result.error ?? result.skippedReason ?? "Could not save the daily closeout.");
        return;
      }
      await refreshReconciliation();
      setNote(`${row.label} closeout saved for ${businessDate}.`);
    } finally {
      setLoading(false);
    }
  };

  return (
    <article className="shop-settings-card payment-operations-panel">
      <header>
        <WalletCards size={20} />
        <div>
          <strong>Merchant payments and daily closeout</strong>
          <span>Configure only this shop's wallets and reconcile what each branch actually received.</span>
        </div>
        <button className="icon-toggle" type="button" onClick={() => void refresh()} title="Refresh payment operations" disabled={loading}>
          <RefreshCw size={17} />
        </button>
      </header>

      {!remoteStore ? (
        <p className="empty-note">Connect this shop to Supabase before managing merchant wallets and daily reconciliation.</p>
      ) : (
        <>
          <section className="payment-account-workspace">
            <div className="settings-section-heading">
              <strong>{form.id ? "Edit merchant account" : "Add merchant account"}</strong>
              <span>Use a branch scope only when a wallet is not shared by the whole shop.</span>
            </div>
            <div className="payment-account-form-grid">
              <label>
                <span>Payment method</span>
                <select value={form.method} onChange={(event) => setForm((current) => ({ ...current, method: event.target.value as DigitalPaymentMethod }))}>
                  {paymentMethodOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                </select>
              </label>
              <label>
                <span>Scope</span>
                <select value={form.branchId} onChange={(event) => setForm((current) => ({ ...current, branchId: event.target.value }))}>
                  <option value="">All branches</option>
                  {activeBranches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
                </select>
              </label>
              <label>
                <span>Cashier label</span>
                <input value={form.label} maxLength={100} onChange={(event) => setForm((current) => ({ ...current, label: event.target.value }))} placeholder="Main KBZPay QR" />
              </label>
              <label>
                <span>Account or merchant reference</span>
                <input value={form.accountReference} maxLength={180} onChange={(event) => setForm((current) => ({ ...current, accountReference: event.target.value }))} placeholder="Phone, merchant ID, or bank account" />
              </label>
              <label className="payment-account-form-wide">
                <span>Static QR payload</span>
                <input value={form.qrPayload} maxLength={2000} onChange={(event) => setForm((current) => ({ ...current, qrPayload: event.target.value }))} placeholder="Optional payload from the merchant payment provider" />
              </label>
              <label className="payment-account-toggle">
                <input type="checkbox" checked={form.isDefault} onChange={(event) => setForm((current) => ({ ...current, isDefault: event.target.checked }))} />
                Default for this method and scope
              </label>
              {form.id && (
                <label className="payment-account-toggle">
                  <input type="checkbox" checked={form.isActive} onChange={(event) => setForm((current) => ({ ...current, isActive: event.target.checked }))} />
                  Active account
                </label>
              )}
            </div>
            <div className="supplier-form-actions">
              <button className="admin-primary" type="button" onClick={() => void saveAccount()} disabled={loading}>
                {form.id ? <Save size={17} /> : <Plus size={17} />}
                {form.id ? "Save account" : "Add account"}
              </button>
              {form.id && (
                <button className="form-secondary-action" type="button" onClick={() => setForm(emptyAccountForm())} disabled={loading}>
                  <X size={17} />
                  Cancel
                </button>
              )}
            </div>

            <div className="payment-account-list" aria-label="Merchant payment accounts">
              {accounts.map((account) => {
                const branchName = account.branchId ? activeBranches.find((branch) => branch.id === account.branchId)?.name ?? "Branch" : "All branches";
                const methodName = paymentMethodOptions.find((option) => option.id === account.method)?.label ?? account.method;
                return (
                  <article key={account.id} className={!account.isActive ? "inactive" : ""}>
                    <div>
                      <strong>{account.label}</strong>
                      <span>{methodName} · {branchName}{account.isDefault ? " · Default" : ""}</span>
                      <small>{account.accountReference ?? "No merchant reference saved"}</small>
                    </div>
                    <div>
                      <span className={account.isActive ? "status-chip" : "status-chip muted"}>{account.isActive ? "Active" : "Retired"}</span>
                      <button type="button" onClick={() => setForm(accountForm(account))} title={`Edit ${account.label}`} disabled={loading}><Pencil size={16} /></button>
                      {account.isActive && <button type="button" onClick={() => void retireAccount(account)} title={`Retire ${account.label}`} disabled={loading}><Archive size={16} /></button>}
                    </div>
                  </article>
                );
              })}
              {!loading && !accounts.length && <p className="empty-note">No merchant payment accounts yet. Cashiers can still use cash and manually confirmed payments.</p>}
            </div>
          </section>

          <section className="wallet-closeout-workspace">
            <div className="settings-section-heading">
              <strong>Daily digital payment closeout</strong>
              <span>Expected totals come from completed sales only. Enter the amount shown in the merchant app or bank.</span>
            </div>
            <div className="wallet-closeout-filters">
              <label>
                <span>Branch</span>
                <select value={reconciliationBranchId || defaultBranchId} onChange={(event) => setReconciliationBranchId(event.target.value)}>
                  {activeBranches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
                </select>
              </label>
              <label>
                <span>Business date</span>
                <input type="date" value={businessDate} onChange={(event) => setBusinessDate(event.target.value)} />
              </label>
              <button className="form-secondary-action" type="button" onClick={() => void refreshReconciliation()} disabled={loading}>
                <RefreshCw size={17} />
                Load totals
              </button>
            </div>
            <div className="wallet-reconciliation-list">
              {reconciliations.map((row) => {
                const entered = actualAmounts[row.paymentAccountId];
                const previewAmount = entered === "" ? undefined : Number(entered);
                const previewVariance = typeof previewAmount === "number" && Number.isFinite(previewAmount)
                  ? previewAmount - row.expectedAmount
                  : row.variance;
                return (
                  <article key={row.paymentAccountId}>
                    <div className="wallet-reconciliation-heading">
                      <div>
                        <strong>{row.label}</strong>
                        <span>{paymentMethodOptions.find((option) => option.id === row.method)?.label ?? row.method}</span>
                      </div>
                      <strong>{formatMoney(row.expectedAmount)}</strong>
                    </div>
                    <div className="wallet-reconciliation-fields">
                      <label>
                        <span>Actual received</span>
                        <input
                          inputMode="decimal"
                          type="number"
                          min="0"
                          step="0.01"
                          value={entered ?? ""}
                          onChange={(event) => setActualAmounts((current) => ({ ...current, [row.paymentAccountId]: event.target.value }))}
                          placeholder="Amount in merchant app"
                        />
                      </label>
                      <label>
                        <span>Variance</span>
                        <output className={previewVariance === undefined || previewVariance === 0 ? "balanced" : previewVariance < 0 ? "short" : "over"}>
                          {previewVariance === undefined ? "Not counted" : formatMoney(previewVariance)}
                        </output>
                      </label>
                      <label className="wallet-closeout-note">
                        <span>Note</span>
                        <input value={reconciliationNotes[row.paymentAccountId] ?? ""} maxLength={500} onChange={(event) => setReconciliationNotes((current) => ({ ...current, [row.paymentAccountId]: event.target.value }))} placeholder="Optional variance note" />
                      </label>
                      <button type="button" className="wallet-closeout-save" onClick={() => void saveReconciliation(row)} disabled={loading || parseActualAmount(entered) === undefined}>
                        <CheckCircle2 size={17} />
                        Save closeout
                      </button>
                    </div>
                  </article>
                );
              })}
              {!loading && !reconciliations.length && <p className="empty-note">No configured merchant wallets apply to this branch and date.</p>}
            </div>
          </section>
        </>
      )}
      {note && <p className="admin-provision-note">{note}</p>}
    </article>
  );
}
