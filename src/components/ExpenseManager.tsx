import { useLiveRefresh } from "../hooks/useLiveRefresh";
import { CalendarDays, CircleDollarSign, FileMinus2, Plus, RefreshCw, Save, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isSupabaseUuid } from "../services/catalogService";
import {
  listStoreOperatingExpenses,
  listStorePaymentAccounts,
  recordStoreOperatingExpense,
  voidStoreOperatingExpense
} from "../services/myanmarRetailService";
import { isSupabaseConfigured } from "../services/supabase";
import { useT } from "../i18n/language";
import type { StringKey, Translator } from "../i18n/strings";
import { localizeServiceError } from "../utils/serviceErrors";
import { usePOSStore } from "../stores/posStore";
import type {
  OperatingExpense,
  OperatingExpenseCategory,
  OperatingExpensePaymentMethod,
  StorePaymentAccount
} from "../types/pos";
import { formatDateTime, formatMoney, yangonBusinessDate } from "../utils/currency";

const categoryOptions: Array<{ id: OperatingExpenseCategory; labelKey: StringKey }> = [
  { id: "rent", labelKey: "settings.rent" },
  { id: "staff", labelKey: "settings.staffAndPayroll" },
  { id: "utilities", labelKey: "settings.utilities" },
  { id: "transport", labelKey: "settings.transportAndDelivery" },
  { id: "supplies", labelKey: "settings.shopSupplies" },
  { id: "marketing", labelKey: "settings.marketing" },
  { id: "repairs", labelKey: "settings.repairs" },
  { id: "tax_fees", labelKey: "settings.taxAndFees" },
  { id: "other", labelKey: "settings.other" }
];

const methodOptions: Array<{ id: OperatingExpensePaymentMethod; labelKey: StringKey }> = [
  { id: "cash", labelKey: "settings.cashOwnerLedger" },
  { id: "mmqr", labelKey: "settings.brandMMQR" },
  { id: "kbzpay", labelKey: "settings.brandKBZPay" },
  { id: "wavepay", labelKey: "settings.brandWavePay" },
  { id: "aya_pay", labelKey: "settings.brandAYAPay" },
  { id: "cb_pay", labelKey: "settings.brandCBPay" },
  { id: "bank_transfer", labelKey: "settings.bankTransfer" },
  { id: "external", labelKey: "settings.externalPersonalFunds" }
];

function dateOffset(value: string, days: number) {
  // UTC arithmetic on a YYYY-MM-DD business date: device timezone/DST must
  // not shift the result.
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function methodLabel(method: OperatingExpensePaymentMethod, t: Translator) {
  const option = methodOptions.find((entry) => entry.id === method);
  return option ? t(option.labelKey) : method;
}

function categoryLabel(category: OperatingExpenseCategory, t: Translator) {
  const option = categoryOptions.find((entry) => entry.id === category);
  return option ? t(option.labelKey) : category;
}

export function ExpenseManager() {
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
  const today = useMemo(yangonBusinessDate, []);
  const [expenses, setExpenses] = useState<OperatingExpense[]>([]);
  const [accounts, setAccounts] = useState<StorePaymentAccount[]>([]);
  const [filterBranchId, setFilterBranchId] = useState("");
  const [filterFrom, setFilterFrom] = useState(() => dateOffset(yangonBusinessDate(), -30));
  const [filterTo, setFilterTo] = useState(today);
  const [form, setForm] = useState({
    branchId: defaultBranchId,
    expenseDate: today,
    category: "other" as OperatingExpenseCategory,
    description: "",
    amount: "",
    paymentMethod: "cash" as OperatingExpensePaymentMethod,
    paymentAccountId: "",
    reference: "",
    note: ""
  });
  const [voidingId, setVoidingId] = useState("");
  const [voidReason, setVoidReason] = useState("");
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!remoteStore) {
      setExpenses([]);
      setAccounts([]);
      return;
    }

    setLoading(true);
    try {
      const [expenseResult, accountResult] = await Promise.all([
        listStoreOperatingExpenses(storeId, {
          branchId: filterBranchId || undefined,
          startDate: filterFrom || undefined,
          endDate: filterTo || undefined
        }),
        listStorePaymentAccounts(storeId)
      ]);
      if (expenseResult.expenses) {
        setExpenses(expenseResult.expenses);
      } else {
        setNote(localizeServiceError(t, expenseResult.error ?? expenseResult.skippedReason) ?? t("settings.couldNotLoadExpenses"));
      }
      if (accountResult.paymentAccounts) {
        setAccounts(accountResult.paymentAccounts);
      } else if (!expenseResult.error) {
        setNote(localizeServiceError(t, accountResult.error ?? accountResult.skippedReason) ?? t("settings.couldNotLoadMerchantAccounts"));
      }
    } finally {
      setLoading(false);
    }
  }, [filterBranchId, filterFrom, filterTo, remoteStore, storeId]);

    // Cross-device: pick up other devices' changes without manual refresh.
  useLiveRefresh(refresh, { intervalMs: 45000, runImmediately: false });

  useEffect(() => {
    if (defaultBranchId && !form.branchId) {
      setForm((current) => ({ ...current, branchId: defaultBranchId }));
    }
  }, [defaultBranchId, form.branchId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const selectedMethodNeedsAccount = form.paymentMethod !== "cash" && form.paymentMethod !== "external";
  const availableAccounts = useMemo(
    () =>
      accounts.filter(
        (account) =>
          account.isActive &&
          account.method === form.paymentMethod &&
          (!account.branchId || account.branchId === form.branchId)
      ),
    [accounts, form.branchId, form.paymentMethod]
  );
  const activeTotal = expenses.reduce((sum, expense) => sum + (expense.status === "active" ? expense.amount : 0), 0);

  const saveExpense = async () => {
    const amount = Number(form.amount);
    if (!form.branchId || !form.expenseDate || !form.description.trim() || !Number.isFinite(amount) || amount <= 0) {
      setNote(t("settings.chooseABranchAndDateThen"));
      return;
    }
    if (selectedMethodNeedsAccount && !form.paymentAccountId) {
      setNote(t("settings.chooseTheMerchantAccountUsedFor"));
      return;
    }
    if (!remoteStore) {
      setNote(t("settings.connectThisShopToSupabaseBefore"));
      return;
    }

    setLoading(true);
    setNote("");
    try {
      const result = await recordStoreOperatingExpense(storeId, {
        branchId: form.branchId,
        expenseDate: form.expenseDate,
        category: form.category,
        description: form.description,
        amount,
        paymentMethod: form.paymentMethod,
        paymentAccountId: selectedMethodNeedsAccount ? form.paymentAccountId : undefined,
        reference: form.reference,
        note: form.note
      });
      if (result.error || result.skippedReason) {
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotRecordTheExpense"));
        return;
      }
      setForm((current) => ({
        ...current,
        description: "",
        amount: "",
        paymentAccountId: "",
        reference: "",
        note: ""
      }));
      await refresh();
      setNote(t("settings.expenseRecordedDigitalWalletCloseoutTotals"));
    } finally {
      setLoading(false);
    }
  };

  const submitVoid = async (expense: OperatingExpense) => {
    if (!voidReason.trim()) {
      setNote(t("settings.enterAReasonBeforeVoidingThis"));
      return;
    }
    setLoading(true);
    setNote("");
    try {
      const result = await voidStoreOperatingExpense(storeId, expense.id, voidReason);
      if (result.error || result.skippedReason) {
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotVoidTheExpense"));
        return;
      }
      setVoidingId("");
      setVoidReason("");
      await refresh();
      setNote(t("settings.expenseVoidedTheAuditRecordRemains"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <article className="shop-settings-card expense-manager">
      <header>
        <CircleDollarSign size={20} />
        <div>
          <strong>{t("settings.operatingExpensesAndNetProfit")}</strong>
          <span>{t("settings.recordRentPayrollUtilitiesTransportSupplies")}</span>
        </div>
        <button className="icon-toggle" type="button" onClick={() => void refresh()} title={t("settings.refreshExpenseLedger")} disabled={loading}>
          <RefreshCw size={17} />
        </button>
      </header>

      {!remoteStore ? (
        <p className="empty-note">{t("settings.connectThisShopToSupabaseBefore")}</p>
      ) : (
        <>
          <p className="expense-ledger-note">
            {t("settings.cashEntriesHereAreOwnerLedger")}
          </p>
          <div className="expense-form-grid">
            <label>
              <span>{t("settings.branch")}</span>
              <select value={form.branchId} onChange={(event) => setForm((current) => ({ ...current, branchId: event.target.value }))}>
                {activeBranches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
              </select>
            </label>
            <label>
              <span>{t("settings.businessDate")}</span>
              <input type="date" value={form.expenseDate} onChange={(event) => setForm((current) => ({ ...current, expenseDate: event.target.value }))} />
            </label>
            <label>
              <span>{t("settings.category")}</span>
              <select value={form.category} onChange={(event) => setForm((current) => ({ ...current, category: event.target.value as OperatingExpenseCategory }))}>
                {categoryOptions.map((option) => <option key={option.id} value={option.id}>{t(option.labelKey)}</option>)}
              </select>
            </label>
            <label>
              <span>{t("settings.paymentSource")}</span>
              <select
                value={form.paymentMethod}
                onChange={(event) => setForm((current) => ({ ...current, paymentMethod: event.target.value as OperatingExpensePaymentMethod, paymentAccountId: "" }))}
              >
                {methodOptions.map((option) => <option key={option.id} value={option.id}>{t(option.labelKey)}</option>)}
              </select>
            </label>
            <label className="expense-form-wide">
              <span>{t("settings.description")}</span>
              <input maxLength={240} value={form.description} onChange={(event) => setForm((current) => ({ ...current, description: event.target.value }))} placeholder={t("settings.eGJuneShopRent")} />
            </label>
            <label>
              <span>{t("settings.amountMmk")}</span>
              <input type="number" min="0" step="0.01" inputMode="decimal" value={form.amount} onChange={(event) => setForm((current) => ({ ...current, amount: event.target.value }))} placeholder="0" />
            </label>
            {selectedMethodNeedsAccount ? (
              <label>
                <span>{t("settings.merchantAccount")}</span>
                <select value={form.paymentAccountId} onChange={(event) => setForm((current) => ({ ...current, paymentAccountId: event.target.value }))}>
                  <option value="">{t("settings.chooseAccount")}</option>
                  {availableAccounts.map((account) => <option key={account.id} value={account.id}>{account.label}</option>)}
                </select>
              </label>
            ) : (
              <div className="expense-account-placeholder">{t("settings.noMerchantAccountNeeded")}</div>
            )}
            <label>
              <span>{t("settings.reference")}</span>
              <input maxLength={180} value={form.reference} onChange={(event) => setForm((current) => ({ ...current, reference: event.target.value }))} placeholder={t("settings.receiptOrVoucherNo")} />
            </label>
            <label>
              <span>{t("settings.note")}</span>
              <input maxLength={500} value={form.note} onChange={(event) => setForm((current) => ({ ...current, note: event.target.value }))} placeholder={t("settings.optionalDetail")} />
            </label>
          </div>
          <div className="expense-form-actions">
            <button className="admin-primary" type="button" onClick={() => void saveExpense()} disabled={loading}>
              <Plus size={17} />
              {t("settings.recordExpense")}
            </button>
            {note && <span className="expense-status-note">{note}</span>}
          </div>

          <div className="expense-ledger-toolbar">
            <div>
              <strong>{t("settings.expenseLedger")}</strong>
              <span>{formatMoney(activeTotal)} active in this view</span>
            </div>
            <label>
              <span>{t("settings.branch")}</span>
              <select value={filterBranchId} onChange={(event) => setFilterBranchId(event.target.value)}>
                <option value="">{t("settings.allBranches")}</option>
                {activeBranches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
              </select>
            </label>
            <label>
              <CalendarDays size={15} />
              <input type="date" value={filterFrom} onChange={(event) => setFilterFrom(event.target.value)} aria-label={t("settings.expenseStartDate")} />
            </label>
            <label>
              <CalendarDays size={15} />
              <input type="date" value={filterTo} onChange={(event) => setFilterTo(event.target.value)} aria-label={t("settings.expenseEndDate")} />
            </label>
          </div>

          <div className="expense-list" aria-label={t("settings.operatingExpenseLedger")}>
            {expenses.map((expense) => (
              <article key={expense.id} className={expense.status === "voided" ? "inactive" : ""}>
                <div>
                  <strong>{expense.description}</strong>
                  <span>{categoryLabel(expense.category, t)} · {expense.branchName ?? t("settings.branch")} · {expense.expenseDate}</span>
                  <small>{methodLabel(expense.paymentMethod, t)}{expense.paymentAccountLabel ? ` · ${expense.paymentAccountLabel}` : ""}{expense.reference ? ` · ${expense.reference}` : ""}</small>
                  {expense.cashShiftId && <small className="expense-source">{t("settings.managerCashDrawerPayout")}</small>}
                  {expense.status === "voided" && <small>Voided: {expense.voidReason ?? t("settings.noReason")} · {expense.voidedAt ? formatDateTime(expense.voidedAt) : ""}</small>}
                </div>
                <div className="expense-list-actions">
                  <strong>{formatMoney(expense.amount)}</strong>
                  <span className={expense.status === "active" ? "status-chip" : "status-chip muted"}>{expense.status === "active" ? t("settings.active") : t("settings.voided2")}</span>
                  {expense.status === "active" && expense.cashShiftId ? (
                    <span className="expense-source locked">{t("settings.returnCashAtTheManagerTerminal")}</span>
                  ) : expense.status === "active" && (voidingId === expense.id ? (
                    <div className="expense-void-controls">
                      <input value={voidReason} maxLength={500} onChange={(event) => setVoidReason(event.target.value)} placeholder={t("settings.voidReason")} aria-label={t("settings.voidReason")} />
                      <button type="button" onClick={() => void submitVoid(expense)} disabled={loading} title={t("settings.confirmVoid")}><Save size={15} /></button>
                      <button type="button" onClick={() => { setVoidingId(""); setVoidReason(""); }} disabled={loading} title={t("settings.cancel")}><X size={15} /></button>
                    </div>
                  ) : (
                    <button type="button" onClick={() => setVoidingId(expense.id)} disabled={loading} title={t("settings.voidExpense")}><FileMinus2 size={16} /></button>
                  ))}
                </div>
              </article>
            ))}
            {!loading && !expenses.length && <p className="empty-note">{t("settings.noExpensesInThisDateRange")}</p>}
          </div>
        </>
      )}
    </article>
  );
}
