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
import { formatMoney } from "../utils/currency";

type Tab = "overview" | "expenses" | "recurring" | "history";
type Range = "daily" | "monthly" | "yearly" | "custom";

const methodOptions: Array<{ value: OperatingExpensePaymentMethod; label: string }> = [
  { value: "cash", label: "Cash" },
  { value: "mmqr", label: "MMQR" },
  { value: "kbzpay", label: "KBZPay" },
  { value: "wavepay", label: "WavePay" },
  { value: "aya_pay", label: "AYA Pay" },
  { value: "cb_pay", label: "CB Pay" },
  { value: "bank_transfer", label: "Bank transfer" },
  { value: "external", label: "External funds" }
];

const frequencyOptions: Array<{ value: RecurrenceFrequency; label: string }> = [
  { value: "weekly", label: "Weekly" },
  { value: "monthly", label: "Monthly" },
  { value: "quarterly", label: "Quarterly" },
  { value: "yearly", label: "Yearly" }
];

function yangonDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Yangon",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function dateRange(range: Range, from: string, to: string) {
  const today = yangonDate();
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
  const safe = typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value);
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

function errorText(result: { error?: string; skippedReason?: string }) {
  return result.error ?? result.skippedReason ?? "The request could not be completed.";
}

export function FinancialManagementPanel() {
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const branches = usePOSStore((state) => state.branches.filter((branch) => branch.isActive));
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const storeId = clients.find((client) => client.id === activeClientId)?.storeId ?? activeClientId;
  const configured = isSupabaseConfigured && isSupabaseUuid(storeId);
  const [tab, setTab] = useState<Tab>("overview");
  const [range, setRange] = useState<Range>("monthly");
  const [customFrom, setCustomFrom] = useState(yangonDate());
  const [customTo, setCustomTo] = useState(yangonDate());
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
    incurredOn: yangonDate(),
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
    startDate: yangonDate(),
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
      setNotice("Connect this shop to Supabase to use financial management.");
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
      if (failures.length) setNotice(errorText(failures[0]));
    } finally {
      setLoading(false);
    }
  }, [categoryFilter, configured, dates.end, dates.start, selectedBranchId, storeId]);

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
      setNotice("Enter a title, choose a category, and use an amount greater than zero.");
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
        setNotice(errorText(result));
        return;
      }
      setExpenseForm((current) => ({ ...current, title: "", amount: "", dueDate: "", recipient: "", referenceNumber: "", notes: "" }));
      setNotice("Expense recorded. It is included in accrual profit for its incurred date.");
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const requestVoidExpense = async (expense: FinancialExpense) => {
    if (expense.paidAmount > 0) {
      setNotice("Void active payments first. The expense itself can only be voided after its payment events are voided.");
      return;
    }
    const reason = window.prompt(`Why are you voiding “${expense.title}”?`);
    if (!reason?.trim()) return;
    setSaving(true);
    try {
      const result = await voidExpense(storeId, expense.id, reason.trim());
      if (result.error || result.skippedReason) {
        setNotice(errorText(result));
        return;
      }
      setNotice("Expense voided. The audit record is retained.");
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const requestVoidPayment = async (expense: FinancialExpense, paymentId: string) => {
    const reason = window.prompt("Why are you voiding this payment?");
    if (!reason?.trim()) return;
    setSaving(true);
    try {
      const result = await voidExpensePayment(storeId, paymentId, reason.trim());
      if (result.error || result.skippedReason) {
        setNotice(errorText(result));
        return;
      }
      setNotice("Payment voided. The unpaid amount has been recalculated.");
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const submitPayment = async (expense: FinancialExpense) => {
    const form = paymentForms[expense.id] ?? { amount: String(expense.outstandingAmount), method: "cash" as const, accountId: "", reference: "" };
    const value = Number(form.amount);
    if (!Number.isFinite(value) || value <= 0 || value > expense.outstandingAmount) {
      setNotice(`Payment must be between 0 and ${amount(expense.outstandingAmount, expense.currency)}.`);
      return;
    }
    const digital = form.method !== "cash" && form.method !== "external";
    if (digital && !form.accountId) {
      setNotice("Choose the wallet or bank account that received this payment.");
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
        setNotice(errorText(result));
        return;
      }
      setNotice("Payment recorded. Expense balance and audit history are updated.");
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const addCategory = async () => {
    if (!categoryForm.name.trim()) {
      setNotice("Enter a category name first.");
      return;
    }
    setSaving(true);
    try {
      const result = await saveExpenseCategory(storeId, { ...categoryForm, isActive: true });
      if (result.error || result.skippedReason) {
        setNotice(errorText(result));
        return;
      }
      setCategoryForm((current) => ({ ...current, name: "" }));
      await refresh();
      setNotice("Category added to this shop.");
    } finally {
      setSaving(false);
    }
  };

  const addRecurring = async () => {
    const value = Number(recurringForm.amount);
    if (!recurringForm.title.trim() || !recurringForm.categoryId || !Number.isFinite(value) || value <= 0) {
      setNotice("Enter a recurring expense name, category, and positive amount.");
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
        setNotice(errorText(result));
        return;
      }
      setRecurringForm((current) => ({ ...current, title: "", amount: "", endDate: "" }));
      await refresh();
      setNotice("Recurring template saved. Use Generate due entries to create expenses through today.");
    } finally {
      setSaving(false);
    }
  };

  const generateDue = async () => {
    setSaving(true);
    try {
      const result = await generateRecurringExpenses(storeId, yangonDate());
      if (result.error || result.skippedReason) {
        setNotice(errorText(result));
        return;
      }
      setNotice(`${result.data ?? 0} recurring expense entr${result.data === 1 ? "y" : "ies"} generated.`);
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
        setNotice(errorText(result));
        return;
      }
      setNotice("Premises setting saved.");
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
        <div className="financial-tabs" role="tablist" aria-label="Financial workspace">
          {([
            ["overview", "Overview", CircleDollarSign],
            ["expenses", "Expenses", Wallet],
            ["recurring", "Recurring", Repeat2],
            ["history", "Audit history", FileClock]
          ] as const).map(([id, label, Icon]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>
              <Icon size={17} />{label}
            </button>
          ))}
        </div>
        <div className="financial-toolbar-actions">
          <button type="button" className="secondary-action" onClick={() => void refresh()} disabled={loading} title="Refresh financial data">
            <RefreshCw size={17} />{loading ? "Refreshing" : "Refresh"}
          </button>
          <button type="button" className="secondary-action" onClick={exportReport} disabled={!profitLoss}>
            <Download size={17} />Export CSV
          </button>
        </div>
      </div>

      <div className="financial-filters">
        <label><span>Period</span><select value={range} onChange={(event) => setRange(event.target.value as Range)}>
          <option value="daily">Today</option><option value="monthly">This month</option><option value="yearly">This year</option><option value="custom">Custom dates</option>
        </select></label>
        {range === "custom" && <>
          <label><span>From</span><input type="date" value={customFrom} onChange={(event) => setCustomFrom(event.target.value)} /></label>
          <label><span>To</span><input type="date" value={customTo} onChange={(event) => setCustomTo(event.target.value)} /></label>
        </>}
        <label><span>Branch</span><select value={branchFilter} onChange={(event) => setBranchFilter(event.target.value)}>
          <option value="all">All branches</option>
          {branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
        </select></label>
        <label><span>Expense category</span><select value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)}>
          <option value="all">All categories</option>
          {activeCategories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
        </select></label>
      </div>

      {notice && <p className="financial-notice" role="status">{notice}</p>}
      {!configured && <p className="financial-warning">Financial records require an authenticated Supabase shop. No local figures are shown as authoritative.</p>}

      {tab === "overview" && (
        <>
          {profitLoss ? <>
            <div className="financial-kpis">
              <article><span>Net sales</span><strong>{amount(profitLoss.netSalesRevenue, profitLoss.currency)}</strong><small>{profitLoss.transactionCount} sale receipts</small></article>
              <article><span>Cost of goods sold</span><strong>{amount(profitLoss.costOfGoodsSold, profitLoss.currency)}</strong><small>Based on saved sale cost snapshots</small></article>
              <article className="positive"><span>Gross profit</span><strong>{amount(profitLoss.grossProfit, profitLoss.currency)}</strong><small>{profitLoss.grossMargin.toFixed(1)}% gross margin</small></article>
              <article><span>Operating expenses</span><strong>{amount(profitLoss.operatingExpenses, profitLoss.currency)}</strong><small>Accrued in selected period</small></article>
              <article className={profitLoss.netProfitBeforeTax >= 0 ? "positive" : "negative"}><span>Net profit before tax</span><strong>{amount(profitLoss.netProfitBeforeTax, profitLoss.currency)}</strong><small>{profitLoss.netProfitMargin.toFixed(1)}% net margin</small></article>
              <article><span>Unpaid expenses</span><strong>{amount(profitLoss.outstandingExpenses, profitLoss.currency)}</strong><small>Outstanding balance in scope</small></article>
            </div>
            <div className="financial-explanation">
              <BadgeCheck size={18} />
              <span>Profit is accrual-based: expenses count when incurred, not when paid. Cash payments are shown separately. This is an operational management report, not a tax filing.</span>
            </div>
            {profitLoss.unallocatedBusinessWideExpenses > 0 && <p className="financial-warning">Shop-wide expenses are not allocated to the selected branch. Unallocated: {amount(profitLoss.unallocatedBusinessWideExpenses, profitLoss.currency)}.</p>}
            {profitLoss.legacyOperatingExpenses > 0 && <p className="financial-warning">This period also contains {amount(profitLoss.legacyOperatingExpenses, profitLoss.currency)} from older cash-basis expense entries. Review the old expense list before comparing periods.</p>}
          </> : <div className="financial-empty">{loading ? "Loading verified financial figures…" : "No financial report is available for this date range."}</div>}
          <section className="financial-settings-row">
            <label><span>Shop premises</span><select value={premisesType} onChange={(event) => setPremisesType(event.target.value)}>
              <option value="owned">Owned</option><option value="rented">Rented</option><option value="provided">Provided / no rent</option>
            </select></label>
            <button type="button" className="secondary-action" onClick={() => void savePremises()} disabled={saving}><Save size={17} />Save premises</button>
          </section>
        </>
      )}

      {tab === "expenses" && (
        <div className="financial-two-column">
          <section className="financial-section">
            <h2><Plus size={19} />Record expense</h2>
            <div className="financial-form-grid">
              <label className="wide"><span>Expense title</span><input value={expenseForm.title} onChange={(event) => setExpenseForm({ ...expenseForm, title: event.target.value })} placeholder="Electricity bill" /></label>
              <label><span>Category</span><select value={expenseForm.categoryId} onChange={(event) => setExpenseForm({ ...expenseForm, categoryId: event.target.value })}>{activeCategories.map((category) => <option key={category.id} value={category.id}>{category.name} · {category.categoryType.replace(/_/g, " ")}</option>)}</select></label>
              <label><span>Amount</span><input type="number" min="0" step="1" inputMode="decimal" value={expenseForm.amount} onChange={(event) => setExpenseForm({ ...expenseForm, amount: event.target.value })} /></label>
              <label><span>Incurred date</span><input type="date" value={expenseForm.incurredOn} onChange={(event) => setExpenseForm({ ...expenseForm, incurredOn: event.target.value })} /></label>
              <label><span>Due date</span><input type="date" value={expenseForm.dueDate} onChange={(event) => setExpenseForm({ ...expenseForm, dueDate: event.target.value })} /></label>
              <label><span>Branch</span><select value={expenseForm.branchId} onChange={(event) => setExpenseForm({ ...expenseForm, branchId: event.target.value })}><option value="shared">Shop-wide</option>{branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}</select></label>
              <label><span>Recipient</span><input value={expenseForm.recipient} onChange={(event) => setExpenseForm({ ...expenseForm, recipient: event.target.value })} placeholder="Paid to" /></label>
              <label><span>Reference</span><input value={expenseForm.referenceNumber} onChange={(event) => setExpenseForm({ ...expenseForm, referenceNumber: event.target.value })} placeholder="Bill / receipt no." /></label>
              <label className="wide"><span>Notes</span><textarea rows={2} value={expenseForm.notes} onChange={(event) => setExpenseForm({ ...expenseForm, notes: event.target.value })} /></label>
            </div>
            <button type="button" className="admin-primary" onClick={() => void submitExpense()} disabled={saving || !configured}><Save size={17} />{saving ? "Saving…" : "Record expense"}</button>
            <div className="financial-category-add">
              <h3>Add a shop category</h3>
              <div className="financial-inline-form">
                <input aria-label="New category name" placeholder="Category name" value={categoryForm.name} onChange={(event) => setCategoryForm({ ...categoryForm, name: event.target.value })} />
                <select aria-label="New category type" value={categoryForm.categoryType} onChange={(event) => setCategoryForm({ ...categoryForm, categoryType: event.target.value as FinancialCategoryType })}>
                  <option value="operating_expense">Operating expense</option><option value="other_income">Other income</option><option value="other_expense">Other expense</option>
                </select>
                <button type="button" className="secondary-action" onClick={() => void addCategory()} disabled={saving}><Plus size={16} />Add</button>
              </div>
            </div>
          </section>

          <section className="financial-section">
            <h2><CalendarDays size={19} />Expense ledger <small>{dates.start} to {dates.end}</small></h2>
            <div className="financial-expense-list">
              {expenses.length ? expenses.map((expense) => {
                const paymentForm = paymentForms[expense.id] ?? {
                  amount: String(expense.outstandingAmount), method: "cash" as const, accountId: "", reference: ""
                };
                const digital = paymentForm.method !== "cash" && paymentForm.method !== "external";
                const paymentAccounts = accounts.filter((account) => account.isActive && account.method === paymentForm.method && (!account.branchId || account.branchId === expense.branchId));
                return <article key={expense.id} className="financial-expense-row">
                  <div className="financial-expense-heading"><div><strong>{expense.title}</strong><small>{expense.categoryName} · {expense.incurredOn} · {expense.branchName ?? "Shop-wide"}</small></div><b>{amount(expense.amount, expense.currency)}</b></div>
                  <div className="financial-expense-balances"><span>{expense.paymentStatus.replace("_", " ")}</span><span>Paid {amount(expense.paidAmount, expense.currency)}</span><span>Due {amount(expense.outstandingAmount, expense.currency)}</span></div>
                  {expense.outstandingAmount > 0 && <div className="financial-payment-form">
                    <input aria-label={`Payment amount for ${expense.title}`} type="number" min="0" max={expense.outstandingAmount} step="1" value={paymentForm.amount} onChange={(event) => setPaymentForms({ ...paymentForms, [expense.id]: { ...paymentForm, amount: event.target.value } })} />
                    <select aria-label={`Payment method for ${expense.title}`} value={paymentForm.method} onChange={(event) => setPaymentForms({ ...paymentForms, [expense.id]: { ...paymentForm, method: event.target.value as OperatingExpensePaymentMethod, accountId: "" } })}>{methodOptions.map((method) => <option key={method.value} value={method.value}>{method.label}</option>)}</select>
                    {digital && <select aria-label={`Payment account for ${expense.title}`} value={paymentForm.accountId} onChange={(event) => setPaymentForms({ ...paymentForms, [expense.id]: { ...paymentForm, accountId: event.target.value } })}><option value="">Choose account</option>{paymentAccounts.map((account) => <option key={account.id} value={account.id}>{account.label}</option>)}</select>}
                    {digital && <input aria-label={`Payment reference for ${expense.title}`} placeholder="Transaction reference" value={paymentForm.reference} onChange={(event) => setPaymentForms({ ...paymentForms, [expense.id]: { ...paymentForm, reference: event.target.value } })} />}
                    <button type="button" className="secondary-action" onClick={() => void submitPayment(expense)} disabled={saving}><Wallet size={16} />Record payment</button>
                  </div>}
                  {expense.notes && <small className="financial-expense-notes">{expense.notes}</small>}
                  {expense.payments.filter((payment) => payment.status === "active").map((payment) => <div className="financial-payment-history" key={payment.id}>
                    <span>{amount(payment.amount, expense.currency)} · {methodOptions.find((method) => method.value === payment.paymentMethod)?.label ?? payment.paymentMethod}{payment.referenceNumber ? ` · ${payment.referenceNumber}` : ""}</span>
                    <button type="button" className="financial-void-action" onClick={() => void requestVoidPayment(expense, payment.id)} disabled={saving}>Void payment</button>
                  </div>)}
                  {expense.paymentStatus !== "voided" && expense.paidAmount === 0 && <button type="button" className="financial-void-action" onClick={() => void requestVoidExpense(expense)} disabled={saving}>Void expense</button>}
                </article>;
              }) : <div className="financial-empty">No expenses match the selected filters.</div>}
            </div>
          </section>
        </div>
      )}

      {tab === "recurring" && (
        <div className="financial-two-column">
          <section className="financial-section">
            <h2><Repeat2 size={19} />Recurring expense template</h2>
            <div className="financial-form-grid">
              <label className="wide"><span>Template name</span><input value={recurringForm.title} onChange={(event) => setRecurringForm({ ...recurringForm, title: event.target.value })} placeholder="Monthly shop rent" /></label>
              <label><span>Category</span><select value={recurringForm.categoryId} onChange={(event) => setRecurringForm({ ...recurringForm, categoryId: event.target.value })}>{operatingCategories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}</select></label>
              <label><span>Amount</span><input type="number" min="0" step="1" value={recurringForm.amount} onChange={(event) => setRecurringForm({ ...recurringForm, amount: event.target.value })} /></label>
              <label><span>Frequency</span><select value={recurringForm.frequency} onChange={(event) => setRecurringForm({ ...recurringForm, frequency: event.target.value as RecurrenceFrequency })}>{frequencyOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
              <label><span>Start date</span><input type="date" value={recurringForm.startDate} onChange={(event) => setRecurringForm({ ...recurringForm, startDate: event.target.value })} /></label>
              <label><span>End date (optional)</span><input type="date" value={recurringForm.endDate} onChange={(event) => setRecurringForm({ ...recurringForm, endDate: event.target.value })} /></label>
              <label><span>Branch</span><select value={recurringForm.branchId} onChange={(event) => setRecurringForm({ ...recurringForm, branchId: event.target.value })}><option value="shared">Shop-wide</option>{branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}</select></label>
            </div>
            <button type="button" className="admin-primary" onClick={() => void addRecurring()} disabled={saving}><Save size={17} />Save template</button>
            <button type="button" className="secondary-action recurring-generate" onClick={() => void generateDue()} disabled={saving}><CalendarDays size={17} />Generate due entries through today</button>
          </section>
          <section className="financial-section">
            <h2><Repeat2 size={19} />Saved schedules</h2>
            <div className="financial-expense-list">
              {templates.length ? templates.map((template) => <RecurringRow key={template.id} template={template} currency={profitLoss?.currency ?? "MMK"} />) : <div className="financial-empty">No recurring expense templates yet.</div>}
            </div>
          </section>
        </div>
      )}

      {tab === "history" && (
        <section className="financial-section">
          <h2><FileClock size={19} />Financial audit history</h2>
          <div className="financial-audit-list">
            {audit.length ? audit.map((entry, index) => <article key={String(entry.id ?? index)}>
              <strong>{String(entry.action ?? "Updated").replace(/_/g, " ")}</strong>
              <span>{String(entry.entity_type ?? "record").replace(/_/g, " ")} · {String(entry.created_at ?? "")}</span>
              {typeof entry.branch_name === "string" && <small>{entry.branch_name}</small>}
            </article>) : <div className="financial-empty">No financial changes have been recorded yet.</div>}
          </div>
        </section>
      )}
    </section>
  );
}

function RecurringRow({ template, currency }: { template: RecurringExpenseTemplate; currency: string }) {
  return <article className="financial-expense-row">
    <div className="financial-expense-heading"><div><strong>{template.title}</strong><small>{template.categoryName} · {template.branchName ?? "Shop-wide"}</small></div><b>{amount(template.amount, currency)}</b></div>
    <div className="financial-expense-balances"><span>{frequencyOptions.find((item) => item.value === template.frequency)?.label ?? template.frequency}</span><span>Next: {template.nextGenerationDate}</span><span>{template.isActive ? "Active" : "Paused"}</span></div>
  </article>;
}
