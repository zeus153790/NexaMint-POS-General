import { useLiveRefresh } from "../hooks/useLiveRefresh";
import {
  BadgeCheck,
  CalendarDays,
  CircleDollarSign,
  Download,
  FileClock,
  Plus,
  RefreshCw,
  Repeat2,
  Save,
  Wallet
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  generateRecurringExpenses,
  getFinancialProfitLoss,
  getStoreFinancialSettings,
  listExpenseCategories,
  listExpenses,
  listFinancialAudit,
  listRecurringExpenseTemplates,
  recordExpensePayment,
  saveExpense,
  saveExpenseCategory,
  saveRecurringExpenseTemplate,
  voidExpense,
  voidExpensePayment,
  updatePremisesType
} from "../services/financialService";
import { useT } from "../i18n/language";
import type { StringKey, Translator } from "../i18n/strings";
import { isSupabaseUuid } from "../services/catalogService";
import { listStorePaymentAccounts } from "../services/myanmarRetailService";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import type {
  FinancialCategoryType,
  FinancialExpense,
  FinancialExpenseCategory,
  FinancialProfitLoss,
  OperatingExpensePaymentMethod,
  RecurrenceFrequency,
  RecurringExpenseTemplate,
  StorePaymentAccount
} from "../types/pos";
import { formatMoney, yangonBusinessDate } from "../utils/currency";

type Tab = "overview" | "expenses" | "recurring" | "history";
type Range = "daily" | "monthly" | "yearly" | "custom";

// Wallet brand names stay as-is; cash / bank transfer / external translate.
const methodOptions: Array<{ value: OperatingExpensePaymentMethod; label?: string; labelKey?: StringKey }> = [
  { value: "cash", labelKey: "pay.cash" },
  { value: "mmqr", label: "MMQR" },
  { value: "kbzpay", label: "KBZPay" },
  { value: "wavepay", label: "WavePay" },
  { value: "aya_pay", label: "AYA Pay" },
  { value: "cb_pay", label: "CB Pay" },
  { value: "bank_transfer", labelKey: "owner.bankTransfer" },
  { value: "external", labelKey: "owner.externalFunds" }
];

const frequencyOptions: Array<{ value: RecurrenceFrequency; labelKey: StringKey }> = [
  { value: "weekly", labelKey: "fin.freqWeekly" },
  { value: "monthly", labelKey: "reports.monthly" },
  { value: "quarterly", labelKey: "fin.freqQuarterly" },
  { value: "yearly", labelKey: "reports.yearly" }
];

function paymentMethodLabel(value: OperatingExpensePaymentMethod, t: Translator) {
  const option = methodOptions.find((method) => method.value === value);
  return option?.labelKey ? t(option.labelKey) : option?.label ?? value;
}

function frequencyLabel(value: RecurrenceFrequency, t: Translator) {
  const option = frequencyOptions.find((item) => item.value === value);
  return option ? t(option.labelKey) : value;
}

function categoryTypeLabel(value: FinancialCategoryType, t: Translator) {
  const labels: Record<FinancialCategoryType, StringKey> = {
    operating_expense: "fin.catOperating",
    other_income: "fin.catOtherIncome",
    other_expense: "fin.catOtherExpense"
  };
  return t(labels[value]);
}

function paymentStatusLabel(value: FinancialExpense["paymentStatus"], t: Translator) {
  const labels: Record<FinancialExpense["paymentStatus"], StringKey> = {
    unpaid: "fin.statusUnpaid",
    partially_paid: "fin.statusPartiallyPaid",
    paid: "fin.statusPaid",
    voided: "fin.statusVoided"
  };
  return t(labels[value]);
}

function dateRange(range: Range, from: string, to: string) {
  const today = yangonBusinessDate();
  if (range === "daily") return { start: today, end: today };
  const monthStart = `${today.slice(0, 7)}-01`;
  if (range === "monthly") {
    const last = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).getUTCDate();
    return { start: monthStart, end: `${today.slice(0, 7)}-${String(last).padStart(2, "0")}` };
  }
  if (range === "yearly") return { start: `${today.slice(0, 4)}-01-01`, end: `${today.slice(0, 4)}-12-31` };
  const first = from || today;
  const last = to || today;
  return first <= last ? { start: first, end: last } : { start: last, end: first };
}

function csvCell(value: string | number) {
  const safe = typeof value === "string" && /^\s*[=+\-@\t\r|]/.test(value) ? `'${value}` : String(value);
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function downloadCsv(name: string, rows: Array<Array<string | number>>) {
  const blob = new Blob([`\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}`], {
    type: "text/csv;charset=utf-8"
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

function amount(value: number, currency: string) {
  return formatMoney(value, currency);
}

function errorText(result: { error?: string; skippedReason?: string }, t: Translator) {
  return result.error ?? result.skippedReason ?? t("fin.requestFailed");
}

export function FinancialManagementPanel() {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  // Select the raw array (stable reference) and filter in useMemo.
  // Filtering inside the Zustand selector returns a new array on every
  // snapshot check, which makes React loop until it white-screens.
  const allBranches = usePOSStore((state) => state.branches);
  const branches = useMemo(() => allBranches.filter((branch) => branch.isActive), [allBranches]);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const storeId = clients.find((client) => client.id === activeClientId)?.storeId ?? activeClientId;
  const configured = isSupabaseConfigured && isSupabaseUuid(storeId);
  const [tab, setTab] = useState<Tab>("overview");
  const [range, setRange] = useState<Range>("monthly");
  const [customFrom, setCustomFrom] = useState(yangonBusinessDate());
  const [customTo, setCustomTo] = useState(yangonBusinessDate());
  const [branchFilter, setBranchFilter] = useState(activeBranchId || "all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [profitLoss, setProfitLoss] = useState<FinancialProfitLoss>();
  const [categories, setCategories] = useState<FinancialExpenseCategory[]>([]);
  const [expenses, setExpenses] = useState<FinancialExpense[]>([]);
  const [templates, setTemplates] = useState<RecurringExpenseTemplate[]>([]);
  const [accounts, setAccounts] = useState<StorePaymentAccount[]>([]);
  const [audit, setAudit] = useState<Array<Record<string, unknown>>>([]);
  const [premisesType, setPremisesType] = useState("owned");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [expenseForm, setExpenseForm] = useState({
    branchId: activeBranchId || "shared",
    categoryId: "",
    title: "",
    amount: "",
    incurredOn: yangonBusinessDate(),
    dueDate: "",
    recipient: "",
    referenceNumber: "",
    notes: ""
  });
  const [paymentForms, setPaymentForms] = useState<Record<string, {
    amount: string;
    method: OperatingExpensePaymentMethod;
    accountId: string;
    reference: string;
  }>>({});
  const [categoryForm, setCategoryForm] = useState({ name: "", categoryType: "operating_expense" as FinancialCategoryType });
  const [recurringForm, setRecurringForm] = useState({
    branchId: activeBranchId || "shared",
    categoryId: "",
    title: "",
    amount: "",
    frequency: "monthly" as RecurrenceFrequency,
    startDate: yangonBusinessDate(),
    endDate: ""
  });
  const dates = useMemo(() => dateRange(range, customFrom, customTo), [customFrom, customTo, range]);
  const selectedBranchId = branchFilter === "all" ? undefined : branchFilter;
  const activeCategories = useMemo(() => categories.filter((category) => category.isActive), [categories]);
  const operatingCategories = useMemo(
    () => activeCategories.filter((category) => category.categoryType === "operating_expense"),
    [activeCategories]
  );

  const refresh = useCallback(async () => {
    if (!configured) {
      setNotice(t("fin.connectNotice"));
      return;
    }
    setLoading(true);
    setNotice("");
    try {
      const [categoryResult, expenseResult, profitLossResult, accountResult, templateResult, settingsResult, auditResult] =
        await Promise.all([
          listExpenseCategories(storeId),
          listExpenses(storeId, {
            branchId: selectedBranchId,
            startDate: dates.start,
            endDate: dates.end,
            categoryId: categoryFilter === "all" ? undefined : categoryFilter
          }),
          getFinancialProfitLoss(storeId, dates.start, dates.end, selectedBranchId),
          listStorePaymentAccounts(storeId, selectedBranchId),
          listRecurringExpenseTemplates(storeId),
          getStoreFinancialSettings(storeId),
          listFinancialAudit(storeId, 100)
        ]);
      const failures = [categoryResult, expenseResult, profitLossResult, accountResult, templateResult, settingsResult, auditResult]
        .filter((result) => result.error || result.skippedReason);
      if (categoryResult.data) setCategories(categoryResult.data);
      if (expenseResult.data) setExpenses(expenseResult.data);
      if (profitLossResult.data) setProfitLoss(profitLossResult.data);
      if (accountResult.paymentAccounts) setAccounts(accountResult.paymentAccounts);
      if (templateResult.data) setTemplates(templateResult.data);
      if (settingsResult.data) setPremisesType(settingsResult.data.premisesType);
      if (auditResult.data) setAudit(auditResult.data);
      if (failures.length) setNotice(errorText(failures[0], t));
    } finally {
      setLoading(false);
    }
  }, [categoryFilter, configured, dates.end, dates.start, selectedBranchId, storeId, t]);

    // Cross-device: pick up other devices' changes without manual refresh.
  useLiveRefresh(refresh, { intervalMs: 45000, runImmediately: false });

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!expenseForm.categoryId && operatingCategories.length) {
      setExpenseForm((current) => ({ ...current, categoryId: operatingCategories[0].id }));
    }
    if (!recurringForm.categoryId && operatingCategories.length) {
      setRecurringForm((current) => ({ ...current, categoryId: operatingCategories[0].id }));
    }
  }, [expenseForm.categoryId, operatingCategories, recurringForm.categoryId]);

  const submitExpense = async () => {
    const value = Number(expenseForm.amount);
    if (!expenseForm.title.trim() || !expenseForm.categoryId || !Number.isFinite(value) || value <= 0) {
      setNotice(t("fin.expenseInvalid"));
      return;
    }
    setSaving(true);
    setNotice("");
    try {
      const result = await saveExpense(storeId, {
        branchId: expenseForm.branchId === "shared" ? undefined : expenseForm.branchId,
        categoryId: expenseForm.categoryId,
        title: expenseForm.title,
        amount: value,
        incurredOn: expenseForm.incurredOn,
        dueDate: expenseForm.dueDate || undefined,
        recipient: expenseForm.recipient || undefined,
        referenceNumber: expenseForm.referenceNumber || undefined,
        notes: expenseForm.notes || undefined
      });
      if (result.error || result.skippedReason) {
        setNotice(errorText(result, t));
        return;
      }
      setExpenseForm((current) => ({ ...current, title: "", amount: "", dueDate: "", recipient: "", referenceNumber: "", notes: "" }));
      setNotice(t("fin.expenseRecorded"));
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const requestVoidExpense = async (expense: FinancialExpense) => {
    if (expense.paidAmount > 0) {
      setNotice(t("fin.voidPaymentsFirst"));
      return;
    }
    const reason = window.prompt(t("fin.voidExpensePrompt", { title: expense.title }));
    if (!reason?.trim()) return;
    setSaving(true);
    try {
      const result = await voidExpense(storeId, expense.id, reason.trim());
      if (result.error || result.skippedReason) {
        setNotice(errorText(result, t));
        return;
      }
      setNotice(t("fin.expenseVoided"));
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const requestVoidPayment = async (expense: FinancialExpense, paymentId: string) => {
    const reason = window.prompt(t("fin.voidPaymentPrompt"));
    if (!reason?.trim()) return;
    setSaving(true);
    try {
      const result = await voidExpensePayment(storeId, paymentId, reason.trim());
      if (result.error || result.skippedReason) {
        setNotice(errorText(result, t));
        return;
      }
      setNotice(t("fin.paymentVoided"));
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const submitPayment = async (expense: FinancialExpense) => {
    const form = paymentForms[expense.id] ?? { amount: String(expense.outstandingAmount), method: "cash" as const, accountId: "", reference: "" };
    const value = Number(form.amount);
    if (!Number.isFinite(value) || value <= 0 || value > expense.outstandingAmount) {
      setNotice(t("fin.paymentRange", { amount: amount(expense.outstandingAmount, expense.currency) }));
      return;
    }
    const digital = form.method !== "cash" && form.method !== "external";
    if (digital && !form.accountId) {
      setNotice(t("fin.chooseWalletAccount"));
      return;
    }
    setSaving(true);
    setNotice("");
    try {
      const result = await recordExpensePayment(storeId, {
        expenseId: expense.id,
        amount: value,
        method: form.method,
        paymentAccountId: digital ? form.accountId : undefined,
        referenceNumber: form.reference || undefined
      });
      if (result.error || result.skippedReason) {
        setNotice(errorText(result, t));
        return;
      }
      setNotice(t("fin.paymentRecorded"));
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const addCategory = async () => {
    if (!categoryForm.name.trim()) {
      setNotice(t("fin.categoryNameFirst"));
      return;
    }
    setSaving(true);
    try {
      const result = await saveExpenseCategory(storeId, { ...categoryForm, isActive: true });
      if (result.error || result.skippedReason) {
        setNotice(errorText(result, t));
        return;
      }
      setCategoryForm((current) => ({ ...current, name: "" }));
      await refresh();
      setNotice(t("fin.categoryAdded"));
    } finally {
      setSaving(false);
    }
  };

  const addRecurring = async () => {
    const value = Number(recurringForm.amount);
    if (!recurringForm.title.trim() || !recurringForm.categoryId || !Number.isFinite(value) || value <= 0) {
      setNotice(t("fin.recurringInvalid"));
      return;
    }
    setSaving(true);
    try {
      const result = await saveRecurringExpenseTemplate(storeId, {
        branchId: recurringForm.branchId === "shared" ? undefined : recurringForm.branchId,
        categoryId: recurringForm.categoryId,
        title: recurringForm.title,
        amount: value,
        frequency: recurringForm.frequency,
        startDate: recurringForm.startDate,
        endDate: recurringForm.endDate || undefined,
        isActive: true
      });
      if (result.error || result.skippedReason) {
        setNotice(errorText(result, t));
        return;
      }
      setRecurringForm((current) => ({ ...current, title: "", amount: "", endDate: "" }));
      await refresh();
      setNotice(t("fin.templateSaved"));
    } finally {
      setSaving(false);
    }
  };

  const generateDue = async () => {
    setSaving(true);
    try {
      const result = await generateRecurringExpenses(storeId, yangonBusinessDate());
      if (result.error || result.skippedReason) {
        setNotice(errorText(result, t));
        return;
      }
      setNotice(t("fin.generatedEntries", { count: result.data ?? 0 }));
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const savePremises = async () => {
    setSaving(true);
    try {
      const result = await updatePremisesType(storeId, premisesType);
      if (result.error || result.skippedReason) {
        setNotice(errorText(result, t));
        return;
      }
      setNotice(t("fin.premisesSaved"));
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const exportReport = () => {
    if (!profitLoss) return;
    const reportRows: Array<Array<string | number>> = [
      ["NexaMint POS - Profit & Loss"],
      ["Period", profitLoss.startDate, profitLoss.endDate],
      ["Branch", selectedBranchId ? branches.find((branch) => branch.id === selectedBranchId)?.name ?? "Selected branch" : "All branches"],
      ["Metric", "Amount", "Currency"],
      ["Net sales revenue", profitLoss.netSalesRevenue, profitLoss.currency],
      ["Cost of goods sold", profitLoss.costOfGoodsSold, profitLoss.currency],
      ["Gross profit", profitLoss.grossProfit, profitLoss.currency],
      ["Operating expenses (incurred)", profitLoss.operatingExpenses, profitLoss.currency],
      ["Operating profit", profitLoss.operatingProfit, profitLoss.currency],
      ["Other income", profitLoss.otherIncome, profitLoss.currency],
      ["Other expenses", profitLoss.otherExpenses, profitLoss.currency],
      ["Net profit before tax", profitLoss.netProfitBeforeTax, profitLoss.currency],
      ["Outstanding expense balances", profitLoss.outstandingExpenses, profitLoss.currency],
      ["Cash payments recorded in period", profitLoss.actualCashPayments, profitLoss.currency],
      ["Unallocated shop-wide expenses", profitLoss.unallocatedBusinessWideExpenses, profitLoss.currency],
      ["Legacy expense records (cash basis)", profitLoss.legacyOperatingExpenses, profitLoss.currency],
      [],
      ["Expense detail", "Category", "Title", "Incurred on", "Branch", "Amount", "Paid", "Outstanding", "Status"]
    ];
    for (const expense of expenses) {
      reportRows.push([
        expense.categoryType,
        expense.categoryName,
        expense.title,
        expense.incurredOn,
        expense.branchName ?? "Shop-wide",
        expense.amount,
        expense.paidAmount,
        expense.outstandingAmount,
        expense.paymentStatus
      ]);
    }
    downloadCsv(`nexamint-financial-${dates.start}-to-${dates.end}.csv`, reportRows);
  };

  return (
    <section className="financial-workspace">
      <div className="financial-toolbar">
        <div className="financial-tabs" role="tablist" aria-label={t("fin.workspaceLabel")}>
          {([
            ["overview", "fin.overview", CircleDollarSign],
            ["expenses", "fin.expenses", Wallet],
            ["recurring", "fin.recurring", Repeat2],
            ["history", "fin.auditHistory", FileClock]
          ] as const).map(([id, labelKey, Icon]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>
              <Icon size={17} />{t(labelKey)}
            </button>
          ))}
        </div>
        <div className="financial-toolbar-actions">
          <button type="button" className="secondary-action" onClick={() => void refresh()} disabled={loading} title={t("fin.refreshTitle")}>
            <RefreshCw size={17} />{loading ? t("fin.refreshing") : t("common.refresh")}
          </button>
          <button type="button" className="secondary-action" onClick={exportReport} disabled={!profitLoss}>
            <Download size={17} />{t("owner.exportCsv")}
          </button>
        </div>
      </div>

      <div className="financial-filters">
        <label><span>{t("fin.period")}</span><select value={range} onChange={(event) => setRange(event.target.value as Range)}>
          <option value="daily">{t("fin.today")}</option><option value="monthly">{t("fin.thisMonth")}</option><option value="yearly">{t("fin.thisYear")}</option><option value="custom">{t("fin.customDates")}</option>
        </select></label>
        {range === "custom" && <>
          <label><span>{t("fin.from")}</span><input type="date" value={customFrom} onChange={(event) => setCustomFrom(event.target.value)} /></label>
          <label><span>{t("fin.to")}</span><input type="date" value={customTo} onChange={(event) => setCustomTo(event.target.value)} /></label>
        </>}
        <label><span>{t("owner.branch")}</span><select value={branchFilter} onChange={(event) => setBranchFilter(event.target.value)}>
          <option value="all">{t("pay.allBranches")}</option>
          {branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
        </select></label>
        <label><span>{t("fin.expenseCategory")}</span><select value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)}>
          <option value="all">{t("owner.allCategories")}</option>
          {activeCategories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
        </select></label>
      </div>

      {notice && <p className="financial-notice" role="status">{notice}</p>}
      {!configured && <p className="financial-warning">{t("fin.notConfigured")}</p>}

      {tab === "overview" && (
        <>
          {profitLoss ? <>
            <div className="financial-kpis">
              <article><span>{t("fin.netSales")}</span><strong>{amount(profitLoss.netSalesRevenue, profitLoss.currency)}</strong><small>{t("fin.saleReceipts", { count: profitLoss.transactionCount })}</small></article>
              <article><span>{t("fin.costOfGoodsSold")}</span><strong>{amount(profitLoss.costOfGoodsSold, profitLoss.currency)}</strong><small>{t("fin.costSnapshotNote")}</small></article>
              <article className="positive"><span>{t("owner.grossProfit")}</span><strong>{amount(profitLoss.grossProfit, profitLoss.currency)}</strong><small>{t("fin.grossMarginValue", { percent: profitLoss.grossMargin.toFixed(1) })}</small></article>
              <article><span>{t("owner.operatingExpenses")}</span><strong>{amount(profitLoss.operatingExpenses, profitLoss.currency)}</strong><small>{t("fin.accruedNote")}</small></article>
              <article className={profitLoss.netProfitBeforeTax >= 0 ? "positive" : "negative"}><span>{t("fin.netProfitBeforeTax")}</span><strong>{amount(profitLoss.netProfitBeforeTax, profitLoss.currency)}</strong><small>{t("fin.netMarginValue", { percent: profitLoss.netProfitMargin.toFixed(1) })}</small></article>
              <article><span>{t("fin.unpaidExpenses")}</span><strong>{amount(profitLoss.outstandingExpenses, profitLoss.currency)}</strong><small>{t("fin.outstandingNote")}</small></article>
            </div>
            <div className="financial-explanation">
              <BadgeCheck size={18} />
              <span>{t("fin.accrualNote")}</span>
            </div>
            {profitLoss.unallocatedBusinessWideExpenses > 0 && <p className="financial-warning">{t("fin.unallocatedWarning", { amount: amount(profitLoss.unallocatedBusinessWideExpenses, profitLoss.currency) })}</p>}
            {profitLoss.legacyOperatingExpenses > 0 && <p className="financial-warning">{t("fin.legacyWarning", { amount: amount(profitLoss.legacyOperatingExpenses, profitLoss.currency) })}</p>}
          </> : <div className="financial-empty">{loading ? t("fin.loadingFigures") : t("fin.noReport")}</div>}
          <section className="financial-settings-row">
            <label><span>{t("fin.shopPremises")}</span><select value={premisesType} onChange={(event) => setPremisesType(event.target.value)}>
              <option value="owned">{t("fin.premisesOwned")}</option><option value="rented">{t("fin.premisesRented")}</option><option value="provided">{t("fin.premisesProvided")}</option>
            </select></label>
            <button type="button" className="secondary-action" onClick={() => void savePremises()} disabled={saving}><Save size={17} />{t("fin.savePremises")}</button>
          </section>
        </>
      )}

      {tab === "expenses" && (
        <div className="financial-two-column">
          <section className="financial-section">
            <h2><Plus size={19} />{t("fin.recordExpense")}</h2>
            <div className="financial-form-grid">
              <label className="wide"><span>{t("fin.expenseTitle")}</span><input value={expenseForm.title} onChange={(event) => setExpenseForm({ ...expenseForm, title: event.target.value })} placeholder={t("fin.expenseTitlePlaceholder")} /></label>
              <label><span>{t("payout.category")}</span><select value={expenseForm.categoryId} onChange={(event) => setExpenseForm({ ...expenseForm, categoryId: event.target.value })}>{activeCategories.map((category) => <option key={category.id} value={category.id}>{category.name} · {categoryTypeLabel(category.categoryType, t)}</option>)}</select></label>
              <label><span>{t("pay.tenderAmount")}</span><input type="number" min="0" step="1" inputMode="decimal" value={expenseForm.amount} onChange={(event) => setExpenseForm({ ...expenseForm, amount: event.target.value })} /></label>
              <label><span>{t("fin.incurredDate")}</span><input type="date" value={expenseForm.incurredOn} onChange={(event) => setExpenseForm({ ...expenseForm, incurredOn: event.target.value })} /></label>
              <label><span>{t("fin.dueDate")}</span><input type="date" value={expenseForm.dueDate} onChange={(event) => setExpenseForm({ ...expenseForm, dueDate: event.target.value })} /></label>
              <label><span>{t("owner.branch")}</span><select value={expenseForm.branchId} onChange={(event) => setExpenseForm({ ...expenseForm, branchId: event.target.value })}><option value="shared">{t("owner.shopWide")}</option>{branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}</select></label>
              <label><span>{t("fin.recipient")}</span><input value={expenseForm.recipient} onChange={(event) => setExpenseForm({ ...expenseForm, recipient: event.target.value })} placeholder={t("fin.recipientPlaceholder")} /></label>
              <label><span>{t("payout.reference")}</span><input value={expenseForm.referenceNumber} onChange={(event) => setExpenseForm({ ...expenseForm, referenceNumber: event.target.value })} placeholder={t("fin.referencePlaceholder")} /></label>
              <label className="wide"><span>{t("owner.notes")}</span><textarea rows={2} value={expenseForm.notes} onChange={(event) => setExpenseForm({ ...expenseForm, notes: event.target.value })} /></label>
            </div>
            <button type="button" className="admin-primary" onClick={() => void submitExpense()} disabled={saving || !configured}><Save size={17} />{saving ? t("owner.saving") : t("fin.recordExpense")}</button>
            <div className="financial-category-add">
              <h3>{t("fin.addCategoryTitle")}</h3>
              <div className="financial-inline-form">
                <input aria-label={t("fin.newCategoryName")} placeholder={t("fin.categoryNamePlaceholder")} value={categoryForm.name} onChange={(event) => setCategoryForm({ ...categoryForm, name: event.target.value })} />
                <select aria-label={t("fin.newCategoryType")} value={categoryForm.categoryType} onChange={(event) => setCategoryForm({ ...categoryForm, categoryType: event.target.value as FinancialCategoryType })}>
                  <option value="operating_expense">{t("fin.catOperating")}</option><option value="other_income">{t("fin.catOtherIncome")}</option><option value="other_expense">{t("fin.catOtherExpense")}</option>
                </select>
                <button type="button" className="secondary-action" onClick={() => void addCategory()} disabled={saving}><Plus size={16} />{t("sell.add")}</button>
              </div>
            </div>
          </section>

          <section className="financial-section">
            <h2><CalendarDays size={19} />{t("fin.expenseLedger")} <small>{t("fin.dateRange", { start: dates.start, end: dates.end })}</small></h2>
            <div className="financial-expense-list">
              {expenses.length ? expenses.map((expense) => {
                const paymentForm = paymentForms[expense.id] ?? {
                  amount: String(expense.outstandingAmount), method: "cash" as const, accountId: "", reference: ""
                };
                const digital = paymentForm.method !== "cash" && paymentForm.method !== "external";
                const paymentAccounts = accounts.filter((account) => account.isActive && account.method === paymentForm.method && (!account.branchId || account.branchId === expense.branchId));
                return <article key={expense.id} className="financial-expense-row">
                  <div className="financial-expense-heading"><div><strong>{expense.title}</strong><small>{expense.categoryName} · {expense.incurredOn} · {expense.branchName ?? t("owner.shopWide")}</small></div><b>{amount(expense.amount, expense.currency)}</b></div>
                  <div className="financial-expense-balances"><span>{paymentStatusLabel(expense.paymentStatus, t)}</span><span>{t("fin.paidAmount", { amount: amount(expense.paidAmount, expense.currency) })}</span><span>{t("fin.dueAmount", { amount: amount(expense.outstandingAmount, expense.currency) })}</span></div>
                  {expense.outstandingAmount > 0 && <div className="financial-payment-form">
                    <input aria-label={t("fin.paymentAmountFor", { title: expense.title })} type="number" min="0" max={expense.outstandingAmount} step="1" value={paymentForm.amount} onChange={(event) => setPaymentForms({ ...paymentForms, [expense.id]: { ...paymentForm, amount: event.target.value } })} />
                    <select aria-label={t("fin.paymentMethodFor", { title: expense.title })} value={paymentForm.method} onChange={(event) => setPaymentForms({ ...paymentForms, [expense.id]: { ...paymentForm, method: event.target.value as OperatingExpensePaymentMethod, accountId: "" } })}>{methodOptions.map((method) => <option key={method.value} value={method.value}>{paymentMethodLabel(method.value, t)}</option>)}</select>
                    {digital && <select aria-label={t("fin.paymentAccountFor", { title: expense.title })} value={paymentForm.accountId} onChange={(event) => setPaymentForms({ ...paymentForms, [expense.id]: { ...paymentForm, accountId: event.target.value } })}><option value="">{t("fin.chooseAccount")}</option>{paymentAccounts.map((account) => <option key={account.id} value={account.id}>{account.label}</option>)}</select>}
                    {digital && <input aria-label={t("fin.paymentReferenceFor", { title: expense.title })} placeholder={t("fin.transactionReference")} value={paymentForm.reference} onChange={(event) => setPaymentForms({ ...paymentForms, [expense.id]: { ...paymentForm, reference: event.target.value } })} />}
                    <button type="button" className="secondary-action" onClick={() => void submitPayment(expense)} disabled={saving}><Wallet size={16} />{t("fin.recordPayment")}</button>
                  </div>}
                  {expense.notes && <small className="financial-expense-notes">{expense.notes}</small>}
                  {expense.payments.filter((payment) => payment.status === "active").map((payment) => <div className="financial-payment-history" key={payment.id}>
                    <span>{amount(payment.amount, expense.currency)} · {paymentMethodLabel(payment.paymentMethod, t)}{payment.referenceNumber ? ` · ${payment.referenceNumber}` : ""}</span>
                    <button type="button" className="financial-void-action" onClick={() => void requestVoidPayment(expense, payment.id)} disabled={saving}>{t("fin.voidPayment")}</button>
                  </div>)}
                  {expense.paymentStatus !== "voided" && expense.paidAmount === 0 && <button type="button" className="financial-void-action" onClick={() => void requestVoidExpense(expense)} disabled={saving}>{t("fin.voidExpense")}</button>}
                </article>;
              }) : <div className="financial-empty">{t("fin.noExpensesMatch")}</div>}
            </div>
          </section>
        </div>
      )}

      {tab === "recurring" && (
        <div className="financial-two-column">
          <section className="financial-section">
            <h2><Repeat2 size={19} />{t("fin.recurringTemplate")}</h2>
            <div className="financial-form-grid">
              <label className="wide"><span>{t("fin.templateName")}</span><input value={recurringForm.title} onChange={(event) => setRecurringForm({ ...recurringForm, title: event.target.value })} placeholder={t("fin.templateNamePlaceholder")} /></label>
              <label><span>{t("payout.category")}</span><select value={recurringForm.categoryId} onChange={(event) => setRecurringForm({ ...recurringForm, categoryId: event.target.value })}>{operatingCategories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}</select></label>
              <label><span>{t("pay.tenderAmount")}</span><input type="number" min="0" step="1" value={recurringForm.amount} onChange={(event) => setRecurringForm({ ...recurringForm, amount: event.target.value })} /></label>
              <label><span>{t("fin.frequency")}</span><select value={recurringForm.frequency} onChange={(event) => setRecurringForm({ ...recurringForm, frequency: event.target.value as RecurrenceFrequency })}>{frequencyOptions.map((option) => <option key={option.value} value={option.value}>{frequencyLabel(option.value, t)}</option>)}</select></label>
              <label><span>{t("fin.startDate")}</span><input type="date" value={recurringForm.startDate} onChange={(event) => setRecurringForm({ ...recurringForm, startDate: event.target.value })} /></label>
              <label><span>{t("fin.endDateOptional")}</span><input type="date" value={recurringForm.endDate} onChange={(event) => setRecurringForm({ ...recurringForm, endDate: event.target.value })} /></label>
              <label><span>{t("owner.branch")}</span><select value={recurringForm.branchId} onChange={(event) => setRecurringForm({ ...recurringForm, branchId: event.target.value })}><option value="shared">{t("owner.shopWide")}</option>{branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}</select></label>
            </div>
            <button type="button" className="admin-primary" onClick={() => void addRecurring()} disabled={saving}><Save size={17} />{t("fin.saveTemplate")}</button>
            <button type="button" className="secondary-action recurring-generate" onClick={() => void generateDue()} disabled={saving}><CalendarDays size={17} />{t("fin.generateDue")}</button>
          </section>
          <section className="financial-section">
            <h2><Repeat2 size={19} />{t("fin.savedSchedules")}</h2>
            <div className="financial-expense-list">
              {templates.length ? templates.map((template) => <RecurringRow key={template.id} template={template} currency={profitLoss?.currency ?? "MMK"} />) : <div className="financial-empty">{t("fin.noTemplates")}</div>}
            </div>
          </section>
        </div>
      )}

      {tab === "history" && (
        <section className="financial-section">
          <h2><FileClock size={19} />{t("fin.auditHistoryTitle")}</h2>
          <div className="financial-audit-list">
            {audit.length ? audit.map((entry, index) => <article key={String(entry.id ?? index)}>
              <strong>{String(entry.action ?? t("fin.auditUpdated")).replace(/_/g, " ")}</strong>
              <span>{String(entry.entity_type ?? t("fin.auditRecord")).replace(/_/g, " ")} · {String(entry.created_at ?? "")}</span>
              {typeof entry.branch_name === "string" && <small>{entry.branch_name}</small>}
            </article>) : <div className="financial-empty">{t("fin.noAudit")}</div>}
          </div>
        </section>
      )}
    </section>
  );
}

function RecurringRow({ template, currency }: { template: RecurringExpenseTemplate; currency: string }) {
  const t = useT();
  return <article className="financial-expense-row">
    <div className="financial-expense-heading"><div><strong>{template.title}</strong><small>{template.categoryName} · {template.branchName ?? t("owner.shopWide")}</small></div><b>{amount(template.amount, currency)}</b></div>
    <div className="financial-expense-balances"><span>{frequencyLabel(template.frequency, t)}</span><span>{t("fin.nextGeneration", { date: template.nextGenerationDate })}</span><span>{template.isActive ? t("fin.active") : t("fin.paused")}</span></div>
  </article>;
}
