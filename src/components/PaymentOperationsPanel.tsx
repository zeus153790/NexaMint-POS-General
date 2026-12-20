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
import type { StringKey } from "../i18n/strings";
import { localizeServiceError } from "../utils/serviceErrors";

const paymentMethodOptions: Array<{ id: DigitalPaymentMethod; labelKey: StringKey }> = [
  { id: "mmqr", labelKey: "settings.brandMMQR" },
  { id: "kbzpay", labelKey: "settings.brandKBZPay" },
  { id: "wavepay", labelKey: "settings.brandWavePay" },
  { id: "aya_pay", labelKey: "settings.brandAYAPay" },
  { id: "cb_pay", labelKey: "settings.brandCBPay" },
  { id: "bank_transfer", labelKey: "settings.bankTransfer" }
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
      setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotLoadPaymentAccounts"));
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
      setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotLoadDailyWalletTotals"));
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
      setNote(t("settings.aMerchantAccountLabelIsRequired"));
      return;
    }
    if (!remoteStore) {
      setNote(t("settings.connectThisShopToSupabaseBefore3"));
      return;
    }

    setLoading(true);
    setNote("");
    try {
      const result = await saveStorePaymentAccount(storeId, form);
      if (result.error || result.skippedReason) {
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotSaveTheMerchantAccount"));
        return;
      }
      setForm(emptyAccountForm());
      await refresh();
      setNote(t("settings.merchantPaymentAccountSavedCashierTerminals"));
    } finally {
      setLoading(false);
    }
  };

  const retireAccount = async (account: StorePaymentAccount) => {
    if (!window.confirm(t("settings.retireConfirmAccount", { name: account.label }))) {
      return;
    }

    setLoading(true);
    try {
      const result = await retireStorePaymentAccount(storeId, account.id);
      if (result.error || result.skippedReason) {
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotRetireTheMerchantAccount"));
        return;
      }
      if (form.id === account.id) {
        setForm(emptyAccountForm());
      }
      await refresh();
      setNote(t("settings.retiredAccount", { name: account.label }));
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
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotSaveTheDailyCloseout"));
        return;
      }
      await refreshReconciliation();
      setNote(t("settings.closeoutSaved", { name: row.label, date: businessDate }));
    } finally {
      setLoading(false);
    }
  };

  return (
    <article className="shop-settings-card payment-operations-panel">
      <header>
        <WalletCards size={20} />
        <div>
          <strong>{t("settings.merchantPaymentsAndDailyCloseout")}</strong>
          <span>{t("settings.configureOnlyThisShopSWallets")}</span>
        </div>
        <button className="icon-toggle" type="button" onClick={() => void refresh()} title={t("settings.refreshPaymentOperations")} disabled={loading}>
          <RefreshCw size={17} />
        </button>
      </header>

      {!remoteStore ? (
        <p className="empty-note">{t("settings.connectThisShopToSupabaseBefore2")}</p>
      ) : (
        <>
          <section className="payment-account-workspace">
            <div className="settings-section-heading">
              <strong>{form.id ? t("settings.editMerchantAccount") : t("settings.addMerchantAccount")}</strong>
              <span>{t("settings.useABranchScopeOnlyWhen")}</span>
            </div>
            <div className="payment-account-form-grid">
              <label>
                <span>{t("settings.paymentMethod")}</span>
                <select value={form.method} onChange={(event) => setForm((current) => ({ ...current, method: event.target.value as DigitalPaymentMethod }))}>
                  {paymentMethodOptions.map((option) => <option key={option.id} value={option.id}>{t(option.labelKey)}</option>)}
                </select>
              </label>
              <label>
                <span>{t("settings.scope")}</span>
                <select value={form.branchId} onChange={(event) => setForm((current) => ({ ...current, branchId: event.target.value }))}>
                  <option value="">{t("settings.allBranches")}</option>
                  {activeBranches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
                </select>
              </label>
              <label>
                <span>{t("settings.cashierLabel")}</span>
                <input value={form.label} maxLength={100} onChange={(event) => setForm((current) => ({ ...current, label: event.target.value }))} placeholder={t("settings.mainKbzpayQr")} />
              </label>
              <label>
                <span>{t("settings.accountOrMerchantReference")}</span>
                <input value={form.accountReference} maxLength={180} onChange={(event) => setForm((current) => ({ ...current, accountReference: event.target.value }))} placeholder={t("settings.phoneMerchantIdOrBankAccount")} />
              </label>
              <label className="payment-account-form-wide">
                <span>{t("settings.staticQrPayload")}</span>
                <input value={form.qrPayload} maxLength={2000} onChange={(event) => setForm((current) => ({ ...current, qrPayload: event.target.value }))} placeholder={t("settings.optionalPayloadFromTheMerchantPayment")} />
              </label>
              <label className="payment-account-toggle">
                <input type="checkbox" checked={form.isDefault} onChange={(event) => setForm((current) => ({ ...current, isDefault: event.target.checked }))} />
                {t("settings.defaultForThisMethodAndScope")}
              </label>
              {form.id && (
                <label className="payment-account-toggle">
                  <input type="checkbox" checked={form.isActive} onChange={(event) => setForm((current) => ({ ...current, isActive: event.target.checked }))} />
                  {t("settings.activeAccount")}
                </label>
              )}
            </div>
            <div className="supplier-form-actions">
              <button className="admin-primary" type="button" onClick={() => void saveAccount()} disabled={loading}>
                {form.id ? <Save size={17} /> : <Plus size={17} />}
                {form.id ? t("settings.saveAccount") : t("settings.addAccount")}
              </button>
              {form.id && (
                <button className="form-secondary-action" type="button" onClick={() => setForm(emptyAccountForm())} disabled={loading}>
                  <X size={17} />
                  {t("settings.cancel")}
                </button>
              )}
            </div>

            <div className="payment-account-list" aria-label={t("settings.merchantPaymentAccounts")}>
              {accounts.map((account) => {
                const branchName = account.branchId ? activeBranches.find((branch) => branch.id === account.branchId)?.name ?? t("settings.branch") : t("settings.allBranches");
                const methodOption = paymentMethodOptions.find((option) => option.id === account.method);
                const methodName = methodOption ? t(methodOption.labelKey) : account.method;
                return (
                  <article key={account.id} className={!account.isActive ? "inactive" : ""}>
                    <div>
                      <strong>{account.label}</strong>
                      <span>{methodName} · {branchName}{account.isDefault ? t("settings.default") : ""}</span>
                      <small>{account.accountReference ?? t("settings.noMerchantReferenceSaved")}</small>
                    </div>
                    <div>
                      <span className={account.isActive ? "status-chip" : "status-chip muted"}>{account.isActive ? t("settings.active") : t("settings.retired")}</span>
                      <button type="button" onClick={() => setForm(accountForm(account))} title={t("settings.editNamed", { name: account.label })} disabled={loading}><Pencil size={16} /></button>
                      {account.isActive && <button type="button" onClick={() => void retireAccount(account)} title={t("settings.retireNamed", { name: account.label })} disabled={loading}><Archive size={16} /></button>}
                    </div>
                  </article>
                );
              })}
              {!loading && !accounts.length && <p className="empty-note">{t("settings.noMerchantPaymentAccountsYetCashiers")}</p>}
            </div>
          </section>

          <section className="wallet-closeout-workspace">
            <div className="settings-section-heading">
              <strong>{t("settings.dailyDigitalPaymentCloseout")}</strong>
              <span>{t("settings.expectedTotalsComeFromCompletedSales")}</span>
            </div>
            <div className="wallet-closeout-filters">
              <label>
                <span>{t("settings.branch")}</span>
                <select value={reconciliationBranchId || defaultBranchId} onChange={(event) => setReconciliationBranchId(event.target.value)}>
                  {activeBranches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
                </select>
              </label>
              <label>
                <span>{t("settings.businessDate")}</span>
                <input type="date" value={businessDate} onChange={(event) => setBusinessDate(event.target.value)} />
              </label>
              <button className="form-secondary-action" type="button" onClick={() => void refreshReconciliation()} disabled={loading}>
                <RefreshCw size={17} />
                {t("settings.loadTotals")}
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
                        <span>{(() => { const o = paymentMethodOptions.find((option) => option.id === row.method); return o ? t(o.labelKey) : row.method; })()}</span>
                      </div>
                      <strong>{formatMoney(row.expectedAmount)}</strong>
                    </div>
                    <div className="wallet-reconciliation-fields">
                      <label>
                        <span>{t("settings.actualReceived")}</span>
                        <input
                          inputMode="decimal"
                          type="number"
                          min="0"
                          step="0.01"
                          value={entered ?? ""}
                          onChange={(event) => setActualAmounts((current) => ({ ...current, [row.paymentAccountId]: event.target.value }))}
                          placeholder={t("settings.amountInMerchantApp")}
                        />
                      </label>
                      <label>
                        <span>{t("settings.variance")}</span>
                        <output className={previewVariance === undefined || previewVariance === 0 ? "balanced" : previewVariance < 0 ? "short" : "over"}>
                          {previewVariance === undefined ? t("settings.notCounted") : formatMoney(previewVariance)}
                        </output>
                      </label>
                      <label className="wallet-closeout-note">
                        <span>{t("settings.note")}</span>
                        <input value={reconciliationNotes[row.paymentAccountId] ?? ""} maxLength={500} onChange={(event) => setReconciliationNotes((current) => ({ ...current, [row.paymentAccountId]: event.target.value }))} placeholder={t("settings.optionalVarianceNote")} />
                      </label>
                      <button type="button" className="wallet-closeout-save" onClick={() => void saveReconciliation(row)} disabled={loading || parseActualAmount(entered) === undefined}>
                        <CheckCircle2 size={17} />
                        {t("settings.saveCloseout")}
                      </button>
                    </div>
                  </article>
                );
              })}
              {!loading && !reconciliations.length && <p className="empty-note">{t("settings.noConfiguredMerchantWalletsApplyTo")}</p>}
            </div>
          </section>
        </>
      )}
      {note && <p className="admin-provision-note">{note}</p>}
    </article>
  );
}
