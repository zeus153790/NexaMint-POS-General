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
import { usePOSStore } from "../stores/posStore";
import type {
  OperatingExpense,
  OperatingExpenseCategory,
  OperatingExpensePaymentMethod,
  StorePaymentAccount
} from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

const categoryOptions: Array<{ id: OperatingExpenseCategory; label: string }> = [
  { id: "rent", label: "Rent" },
  { id: "staff", label: "Staff and payroll" },
  { id: "utilities", label: "Utilities" },
  { id: "transport", label: "Transport and delivery" },
  { id: "supplies", label: "Shop supplies" },
  { id: "marketing", label: "Marketing" },
  { id: "repairs", label: "Repairs" },
  { id: "tax_fees", label: "Tax and fees" },
  { id: "other", label: "Other" }
];

const methodOptions: Array<{ id: OperatingExpensePaymentMethod; label: string }> = [
  { id: "cash", label: "Cash (owner ledger)" },
  { id: "mmqr", label: "MMQR" },
  { id: "kbzpay", label: "KBZPay" },
  { id: "wavepay", label: "WavePay" },
  { id: "aya_pay", label: "AYA Pay" },
  { id: "cb_pay", label: "CB Pay" },
  { id: "bank_transfer", label: "Bank transfer" },
  { id: "external", label: "External / personal funds" }
];

function yangonBusinessDate() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Yangon",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const valueFor = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${valueFor("year")}-${valueFor("month")}-${valueFor("day")}`;
}

function dateOffset(value: string, days: number) {
  const date = new Date(`${value}T00:00:00`);
  date.setDate(date.getDate() + days);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function methodLabel(method: OperatingExpensePaymentMethod) {
  return methodOptions.find((option) => option.id === method)?.label ?? method;
}

function categoryLabel(category: OperatingExpenseCategory) {
  return categoryOptions.find((option) => option.id === category)?.label ?? category;
}

export function ExpenseManager() {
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
        setNote(expenseResult.error ?? expenseResult.skippedReason ?? "Could not load expenses.");
      }
      if (accountResult.paymentAccounts) {
        setAccounts(accountResult.paymentAccounts);
      } else if (!expenseResult.error) {
        setNote(accountResult.error ?? accountResult.skippedReason ?? "Could not load merchant accounts.");
      }
    } finally {
      setLoading(false);
    }
  }, [filterBranchId, filterFrom, filterTo, remoteStore, storeId]);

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
      setNote("Choose a branch and date, then enter a description and amount greater than zero.");
      return;
    }
    if (selectedMethodNeedsAccount && !form.paymentAccountId) {
      setNote("Choose the merchant account used for this digital expense.");
      return;
    }
    if (!remoteStore) {
      setNote("Connect this shop to Supabase before recording owner expenses.");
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
        setNote(result.error ?? result.skippedReason ?? "Could not record the expense.");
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
      setNote("Expense recorded. Digital wallet closeout totals now include it.");
    } finally {
      setLoading(false);
    }
  };

  const submitVoid = async (expense: OperatingExpense) => {
    if (!voidReason.trim()) {
      setNote("Enter a reason before voiding this expense.");
      return;
    }
    setLoading(true);
    setNote("");
    try {
      const result = await voidStoreOperatingExpense(storeId, expense.id, voidReason);
      if (result.error || result.skippedReason) {
        setNote(result.error ?? result.skippedReason ?? "Could not void the expense.");
        return;
      }
      setVoidingId("");
      setVoidReason("");
      await refresh();
      setNote("Expense voided. The audit record remains available.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <article className="shop-settings-card expense-manager">
      <header>
        <CircleDollarSign size={20} />
        <div>
          <strong>Operating expenses and net profit</strong>
          <span>Record rent, payroll, utilities, transport, supplies, and other shop costs for this branch.</span>
        </div>
        <button className="icon-toggle" type="button" onClick={() => void refresh()} title="Refresh expense ledger" disabled={loading}>
          <RefreshCw size={17} />
        </button>
      </header>

      {!remoteStore ? (
        <p className="empty-note">Connect this shop to Supabase before recording owner expenses.</p>
      ) : (
        <>
          <p className="expense-ledger-note">
            Cash entries here are owner-ledger costs and do not change a terminal drawer. Manager cash payouts are recorded from the live cash-shift workspace and appear below with their source.
          </p>
          <div className="expense-form-grid">
            <label>
              <span>Branch</span>
              <select value={form.branchId} onChange={(event) => setForm((current) => ({ ...current, branchId: event.target.value }))}>
                {activeBranches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
              </select>
            </label>
            <label>
              <span>Business date</span>
              <input type="date" value={form.expenseDate} onChange={(event) => setForm((current) => ({ ...current, expenseDate: event.target.value }))} />
            </label>
            <label>
              <span>Category</span>
              <select value={form.category} onChange={(event) => setForm((current) => ({ ...current, category: event.target.value as OperatingExpenseCategory }))}>
                {categoryOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
              </select>
            </label>
            <label>
              <span>Payment source</span>
              <select
                value={form.paymentMethod}
                onChange={(event) => setForm((current) => ({ ...current, paymentMethod: event.target.value as OperatingExpensePaymentMethod, paymentAccountId: "" }))}
              >
                {methodOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
              </select>
            </label>
            <label className="expense-form-wide">
              <span>Description</span>
              <input maxLength={240} value={form.description} onChange={(event) => setForm((current) => ({ ...current, description: event.target.value }))} placeholder="e.g. June shop rent" />
            </label>
            <label>
              <span>Amount (MMK)</span>
              <input type="number" min="0" step="0.01" inputMode="decimal" value={form.amount} onChange={(event) => setForm((current) => ({ ...current, amount: event.target.value }))} placeholder="0" />
            </label>
            {selectedMethodNeedsAccount ? (
              <label>
                <span>Merchant account</span>
                <select value={form.paymentAccountId} onChange={(event) => setForm((current) => ({ ...current, paymentAccountId: event.target.value }))}>
                  <option value="">Choose account</option>
                  {availableAccounts.map((account) => <option key={account.id} value={account.id}>{account.label}</option>)}
                </select>
              </label>
            ) : (
              <div className="expense-account-placeholder">No merchant account needed</div>
            )}
            <label>
              <span>Reference</span>
              <input maxLength={180} value={form.reference} onChange={(event) => setForm((current) => ({ ...current, reference: event.target.value }))} placeholder="Receipt or voucher no." />
            </label>
            <label>
              <span>Note</span>
              <input maxLength={500} value={form.note} onChange={(event) => setForm((current) => ({ ...current, note: event.target.value }))} placeholder="Optional detail" />
            </label>
          </div>
          <div className="expense-form-actions">
            <button className="admin-primary" type="button" onClick={() => void saveExpense()} disabled={loading}>
              <Plus size={17} />
              Record expense
            </button>
            {note && <span className="expense-status-note">{note}</span>}
          </div>

          <div className="expense-ledger-toolbar">
            <div>
              <strong>Expense ledger</strong>
              <span>{formatMoney(activeTotal)} active in this view</span>
            </div>
            <label>
              <span>Branch</span>
              <select value={filterBranchId} onChange={(event) => setFilterBranchId(event.target.value)}>
                <option value="">All branches</option>
                {activeBranches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
              </select>
            </label>
            <label>
              <CalendarDays size={15} />
              <input type="date" value={filterFrom} onChange={(event) => setFilterFrom(event.target.value)} aria-label="Expense start date" />
            </label>
            <label>
              <CalendarDays size={15} />
              <input type="date" value={filterTo} onChange={(event) => setFilterTo(event.target.value)} aria-label="Expense end date" />
            </label>
          </div>

          <div className="expense-list" aria-label="Operating expense ledger">
            {expenses.map((expense) => (
              <article key={expense.id} className={expense.status === "voided" ? "inactive" : ""}>
                <div>
                  <strong>{expense.description}</strong>
                  <span>{categoryLabel(expense.category)} · {expense.branchName ?? "Branch"} · {expense.expenseDate}</span>
                  <small>{methodLabel(expense.paymentMethod)}{expense.paymentAccountLabel ? ` · ${expense.paymentAccountLabel}` : ""}{expense.reference ? ` · ${expense.reference}` : ""}</small>
                  {expense.cashShiftId && <small className="expense-source">Manager cash-drawer payout</small>}
                  {expense.status === "voided" && <small>Voided: {expense.voidReason ?? "No reason"} · {expense.voidedAt ? formatDateTime(expense.voidedAt) : ""}</small>}
                </div>
                <div className="expense-list-actions">
                  <strong>{formatMoney(expense.amount)}</strong>
                  <span className={expense.status === "active" ? "status-chip" : "status-chip muted"}>{expense.status === "active" ? "Active" : "Voided"}</span>
                  {expense.status === "active" && expense.cashShiftId ? (
                    <span className="expense-source locked">Return cash at the manager terminal</span>
                  ) : expense.status === "active" && (voidingId === expense.id ? (
                    <div className="expense-void-controls">
                      <input value={voidReason} maxLength={500} onChange={(event) => setVoidReason(event.target.value)} placeholder="Void reason" aria-label="Void reason" />
                      <button type="button" onClick={() => void submitVoid(expense)} disabled={loading} title="Confirm void"><Save size={15} /></button>
                      <button type="button" onClick={() => { setVoidingId(""); setVoidReason(""); }} disabled={loading} title="Cancel"><X size={15} /></button>
                    </div>
                  ) : (
                    <button type="button" onClick={() => setVoidingId(expense.id)} disabled={loading} title="Void expense"><FileMinus2 size={16} /></button>
                  ))}
                </div>
              </article>
            ))}
            {!loading && !expenses.length && <p className="empty-note">No expenses in this date range.</p>}
          </div>
        </>
      )}
    </article>
  );
}
