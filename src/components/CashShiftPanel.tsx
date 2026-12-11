import { Banknote, CircleCheck, CircleDollarSign, LockKeyhole, Printer, RefreshCw, WifiOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  closeCashShift,
  getActiveCashShift,
  listCashDrawerExpenses,
  openCashShift,
  recordCashDrawerExpense,
  reverseCashDrawerExpense,
  type CashDrawerExpense
} from "../services/cashShiftService";
import { isSupabaseUuid } from "../services/catalogService";
import { getQueuedTransactions } from "../services/offlineQueue";
import { printBrowserCashShiftSummary } from "../services/receiptPrinter";
import { getReceiptSettings } from "../services/receiptSettings";
import { getCashierTerminalSession, saveCashierTerminalSession } from "../services/terminalSession";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import type { CashShift, OperatingExpenseCategory } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

const denominations = [20000, 10000, 5000, 1000, 500, 200, 100, 50];

const payoutCategoryOptions: Array<{ id: OperatingExpenseCategory; label: string }> = [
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

function amountFrom(value: string) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : Number.NaN;
}

function payoutCategoryLabel(category: OperatingExpenseCategory) {
  return payoutCategoryOptions.find((option) => option.id === category)?.label ?? category;
}

export function CashShiftPanel() {
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const activeClient = clients.find((client) => client.id === activeClientId);
  const storeId = activeClient?.storeId ?? "";
  const [shift, setShift] = useState<CashShift>();
  const [lastClosedShift, setLastClosedShift] = useState<CashShift>();
  const [openingFloat, setOpeningFloat] = useState("");
  const [countedCash, setCountedCash] = useState("");
  const [cashCounts, setCashCounts] = useState<Record<number, string>>({});
  const [payoutForm, setPayoutForm] = useState({
    category: "other" as OperatingExpenseCategory,
    description: "",
    amount: "",
    reference: "",
    note: "",
    confirmed: false
  });
  const [drawerPayouts, setDrawerPayouts] = useState<CashDrawerExpense[]>([]);
  const [payoutStatus, setPayoutStatus] = useState("");
  const [reversingPayoutId, setReversingPayoutId] = useState("");
  const [payoutReturnReason, setPayoutReturnReason] = useState("");
  const [closeFormOpen, setCloseFormOpen] = useState(false);
  const [note, setNote] = useState("");
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);
  const shiftLoadSequence = useRef(0);

  const terminalSession = getCashierTerminalSession(storeId);
  const terminalToken = terminalSession?.token ?? "";
  const supported =
    sessionRole === "client" && isSupabaseConfigured && isSupabaseUuid(storeId) && Boolean(terminalToken);

  const denominationTotal = useMemo(
    () => denominations.reduce((sum, denomination) => sum + denomination * Math.max(0, amountFrom(cashCounts[denomination] ?? "0") || 0), 0),
    [cashCounts]
  );
  const expectedCash = shift?.expectedCash ?? shift?.openingFloat ?? 0;
  const closingCash = countedCash.trim() ? amountFrom(countedCash) : denominationTotal;
  const hasCountedCash = Boolean(countedCash.trim()) || denominations.some((denomination) => Boolean(cashCounts[denomination]?.trim()));
  const closingVariance = hasCountedCash && Number.isFinite(closingCash) ? closingCash - expectedCash : undefined;
  const varianceNeedsNote = closingVariance !== undefined && Math.abs(closingVariance) >= 1;
  const isManagerTerminal = terminalSession?.cashierRole === "manager";
  const managerCanRecordPayout = Boolean(shift && isManagerTerminal);

  const loadPayouts = useCallback(async () => {
    if (!supported || !terminalToken || !isManagerTerminal) {
      setDrawerPayouts([]);
      return;
    }

    const result = await listCashDrawerExpenses(storeId, terminalToken);
    if (result.payouts) {
      setDrawerPayouts(result.payouts);
      return;
    }

    setDrawerPayouts([]);
    if (result.error || result.skippedReason) {
      setPayoutStatus(result.error ?? result.skippedReason ?? "Could not load manager drawer payouts.");
    }
  }, [isManagerTerminal, storeId, supported, terminalToken]);

  const loadShift = useCallback(async (quiet = false) => {
    if (!supported || !terminalToken) {
      return;
    }
    const requestSequence = ++shiftLoadSequence.current;
    if (!quiet) {
      setLoading(true);
    }
    try {
      const result = await getActiveCashShift(storeId, terminalToken);
      if (requestSequence !== shiftLoadSequence.current) return;
      const currentSession = getCashierTerminalSession(storeId);
      if (result.error) {
        setStatus(
          currentSession?.activeShiftId
            ? "Could not refresh the cash shift. Its local terminal assignment is retained; reconnect before closing or reconciling it."
            : result.error.includes("get_active_cash_shift")
              ? "Apply the latest cash-shift migration to this project."
              : result.error
        );
        return;
      }

      if (result.shift) {
        setShift(result.shift);
        if (currentSession) {
          saveCashierTerminalSession({ ...currentSession, activeShiftId: result.shift.id });
        }
      } else {
        setShift(undefined);
        if (currentSession) {
          saveCashierTerminalSession({ ...currentSession, activeShiftId: undefined });
        }
        setStatus("");
      }
    } catch {
      if (requestSequence === shiftLoadSequence.current) {
        setStatus("Could not refresh the cash shift. Check the connection and retry.");
      }
    } finally {
      if (requestSequence === shiftLoadSequence.current) {
        setLoading(false);
      }
    }
  }, [storeId, supported, terminalToken]);

  useEffect(() => {
    void loadShift();
  }, [loadShift]);

  useEffect(() => {
    const refresh = () => void loadShift(true);
    const timer = window.setInterval(refresh, 20000);
    window.addEventListener("nexamint:cash-shift-refresh", refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    return () => {
      shiftLoadSequence.current += 1;
      window.clearInterval(timer);
      window.removeEventListener("nexamint:cash-shift-refresh", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [loadShift]);

  useEffect(() => {
    if (!shift || !isManagerTerminal) {
      setDrawerPayouts([]);
      setReversingPayoutId("");
      setPayoutReturnReason("");
      return;
    }
    void loadPayouts();
  }, [isManagerTerminal, loadPayouts, shift?.id]);

  if (!supported || !terminalSession) {
    return null;
  }

  const retainedShiftId = terminalSession.activeShiftId;
  const hasActiveShift = Boolean(shift || retainedShiftId);

  const openShift = async () => {
    const amount = amountFrom(openingFloat || "0");
    if (!Number.isFinite(amount) || amount < 0) {
      setStatus("Opening float must be zero or greater.");
      return;
    }
    setLoading(true);
    try {
      const result = await openCashShift(storeId, terminalSession.token, amount, note);
      if (result.shift) {
        setShift(result.shift);
        setLastClosedShift(undefined);
        saveCashierTerminalSession({ ...terminalSession, activeShiftId: result.shift.id });
        setOpeningFloat("");
        setNote("");
        setStatus("Cash shift opened. Sales will now be assigned to this cashier.");
        window.dispatchEvent(new Event("nexamint:cash-shift-refresh"));
      } else {
        setStatus(result.error ?? result.skippedReason ?? "Could not open the cash shift.");
      }
    } finally {
      setLoading(false);
    }
  };

  const closeShift = async () => {
    if (!shift) {
      return;
    }
    const amount = closingCash;
    if (!hasCountedCash || !Number.isFinite(amount) || amount < 0) {
      setStatus("Enter the cash counted in the drawer or use the denominations below.");
      return;
    }
    if (varianceNeedsNote && !note.trim()) {
      setStatus("Add a close note before recording an over or short drawer.");
      return;
    }

    try {
      const queuedTransactions = await getQueuedTransactions(storeId);
      const unsyncedTransactions = queuedTransactions.filter(
        (transaction) =>
          transaction.syncStatus !== "synced" &&
          (transaction.cashShiftId === shift.id || !transaction.cashShiftId) &&
          (!transaction.branchId || !terminalSession.branchId || transaction.branchId === terminalSession.branchId)
      );
      if (unsyncedTransactions.length) {
        setStatus(
          `Sync or resolve ${unsyncedTransactions.length} queued sale${unsyncedTransactions.length === 1 ? "" : "s"} before closing this shift.`
        );
        return;
      }
    } catch {
      setStatus("Could not verify the offline queue. Keep this shift open and retry after terminal storage is available.");
      return;
    }

    setLoading(true);
    try {
      const result = await closeCashShift(storeId, shift.id, terminalSession.token, amount, note);
      if (result.shift) {
        saveCashierTerminalSession({ ...terminalSession, activeShiftId: undefined });
        setLastClosedShift(result.shift);
        setStatus(`Shift closed. ${result.shift.variance === 0 ? "Drawer balanced." : `Variance ${formatMoney(result.shift.variance ?? 0)}.`}`);
        setShift(undefined);
        setCountedCash("");
        setCashCounts({});
        setNote("");
        setDrawerPayouts([]);
        setReversingPayoutId("");
        setPayoutReturnReason("");
        setCloseFormOpen(false);
        window.dispatchEvent(new Event("nexamint:cash-shift-refresh"));
      } else {
        setStatus(result.error ?? result.skippedReason ?? "Could not close the cash shift.");
      }
    } finally {
      setLoading(false);
    }
  };

  const recordPayout = async () => {
    if (!shift || terminalSession.cashierRole !== "manager") {
      setPayoutStatus("A manager PIN and open manager cash shift are required for a drawer payout.");
      return;
    }

    const amount = amountFrom(payoutForm.amount);
    if (!payoutForm.description.trim() || !Number.isFinite(amount) || amount <= 0) {
      setPayoutStatus("Enter a payout description and an amount greater than zero.");
      return;
    }
    if (!payoutForm.confirmed) {
      setPayoutStatus("Confirm that the cash has physically left this drawer before recording the payout.");
      return;
    }
    if (amount - expectedCash > 0.009) {
      setPayoutStatus(`This payout is greater than the expected drawer cash of ${formatMoney(expectedCash)}.`);
      return;
    }

    setLoading(true);
    setPayoutStatus("");
    try {
      const result = await recordCashDrawerExpense(storeId, terminalSession.token, {
        category: payoutForm.category,
        description: payoutForm.description,
        amount,
        reference: payoutForm.reference,
        note: payoutForm.note
      });
      if (result.error || result.skippedReason || !result.expenseId) {
        setPayoutStatus(result.error ?? result.skippedReason ?? "Could not record the cash-drawer payout.");
        return;
      }

      setPayoutForm({ category: "other", description: "", amount: "", reference: "", note: "", confirmed: false });
      await Promise.all([loadShift(true), loadPayouts()]);
      setPayoutStatus(
        `Payout recorded. Expected drawer cash is now ${formatMoney(result.expectedCash ?? expectedCash - amount)}.`
      );
    } finally {
      setLoading(false);
    }
  };

  const reversePayout = async (payout: CashDrawerExpense) => {
    if (!shift || terminalSession.cashierRole !== "manager") {
      setPayoutStatus("A manager PIN and open manager cash shift are required to return drawer cash.");
      return;
    }
    if (!payoutReturnReason.trim()) {
      setPayoutStatus("Enter why the cash was returned before reversing this payout.");
      return;
    }

    setLoading(true);
    setPayoutStatus("");
    try {
      const result = await reverseCashDrawerExpense(storeId, terminalSession.token, payout.id, payoutReturnReason);
      if (result.error || result.skippedReason || !result.expenseId) {
        setPayoutStatus(result.error ?? result.skippedReason ?? "Could not reverse the cash-drawer payout.");
        return;
      }

      await Promise.all([loadShift(true), loadPayouts()]);
      setReversingPayoutId("");
      setPayoutReturnReason("");
      setPayoutStatus(`Cash return recorded. Expected drawer cash is now ${formatMoney(result.expectedCash ?? expectedCash + payout.amount)}.`);
    } finally {
      setLoading(false);
    }
  };

  const printCloseSummary = () => {
    if (!lastClosedShift) {
      return;
    }
    try {
      printBrowserCashShiftSummary(lastClosedShift, activeClient?.businessName ?? "NexaMint POS", getReceiptSettings(storeId));
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not open the shift summary for printing.");
    }
  };

  return (
    <section className="cash-shift-panel" aria-label="Cash shift">
      <div className="cash-shift-heading">
        {hasActiveShift ? <CircleCheck size={20} /> : <LockKeyhole size={20} />}
        <div>
          <strong>{hasActiveShift ? "Cash shift active" : "Open cash shift"}</strong>
          <span>
            {shift
              ? `${shift.cashierName} · opened ${formatDateTime(shift.openedAt)}`
              : retainedShiftId
                ? "Reconnecting to verify this terminal's active shift."
                : "Open the drawer before taking sales so the cash total can be reconciled."}
          </span>
        </div>
      </div>

      {shift ? (
        <div className="cash-shift-close-workspace">
          <div className="cash-shift-active-summary">
            <div className="cash-shift-close-grid">
            <div className="cash-shift-metric">
              <span>Opening float</span>
              <strong>{formatMoney(shift.openingFloat)}</strong>
            </div>
            <div className="cash-shift-metric">
              <span>Expected cash</span>
              <strong>{formatMoney(expectedCash)}</strong>
            </div>
            </div>
            <button className="cash-shift-close-toggle" type="button" onClick={() => setCloseFormOpen((open) => !open)} disabled={loading}>
              <CircleDollarSign size={18} />
              {closeFormOpen ? "Cancel close" : "Close shift"}
            </button>
          </div>

          {closeFormOpen && (
            <div className="cash-shift-close-form">
              <div>
                <strong>Count this drawer to close</strong>
                <span>Count the physical cash. Sales and cash payouts are included in expected cash.</span>
              </div>
              <div className="cash-shift-close-inputs">
                <label>
                  Counted cash (MMK)
                  <input
                    value={countedCash}
                    onChange={(event) => setCountedCash(event.target.value)}
                    inputMode="decimal"
                    placeholder={denominationTotal ? String(denominationTotal) : "Enter drawer total"}
                    disabled={loading}
                  />
                </label>
                <label>
                  {varianceNeedsNote ? "Close note (required for variance)" : "Close note"}
                  <input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Explain a variance if needed" disabled={loading} />
                </label>
                {closingVariance !== undefined && (
                  <div className={`cash-shift-variance ${closingVariance === 0 ? "balanced" : closingVariance < 0 ? "short" : "over"}`}>
                    <span>{closingVariance === 0 ? "Drawer balanced" : closingVariance < 0 ? "Short" : "Over"}</span>
                    <strong>{formatMoney(Math.abs(closingVariance))}</strong>
                  </div>
                )}
              </div>
              <details className="cash-denomination-panel">
                <summary>
                  <span>Count by denomination</span>
                  <strong>{formatMoney(denominationTotal)}</strong>
                </summary>
                <p>Optional. The total fills the counted-cash field unless you enter a different amount.</p>
                <div className="cash-denomination-grid">
                  {denominations.map((denomination) => (
                    <label key={denomination}>
                      <span>{formatMoney(denomination)}</span>
                      <input
                        type="number"
                        min="0"
                        inputMode="numeric"
                        value={cashCounts[denomination] ?? ""}
                        onChange={(event) => setCashCounts((current) => ({ ...current, [denomination]: event.target.value }))}
                        placeholder="0"
                        disabled={loading}
                      />
                    </label>
                  ))}
                </div>
              </details>
              <div className="cash-shift-close-actions">
                <button type="button" className="secondary-button" onClick={() => setCloseFormOpen(false)} disabled={loading}>Keep shift open</button>
                <button type="button" onClick={() => void closeShift()} disabled={loading || !hasCountedCash}>
                  <CircleDollarSign size={18} /> Confirm close shift
                </button>
              </div>
            </div>
          )}

          {managerCanRecordPayout && (
            <details className="cash-payout-disclosure">
              <summary>
                <CircleDollarSign size={18} />
                <span><strong>Cash payout</strong><small>Record cash that physically leaves this drawer</small></span>
              </summary>
              <section className="cash-payout-panel" aria-label="Manager cash drawer payout">
              <div className="cash-payout-heading">
                <CircleDollarSign size={18} />
                <div>
                  <strong>Manager cash payout</strong>
                  <span>Use only when cash physically leaves this drawer. It lowers expected cash and is included in owner net-profit reporting.</span>
                </div>
              </div>
              <div className="cash-payout-fields">
                <label>
                  Category
                  <select
                    value={payoutForm.category}
                    onChange={(event) => setPayoutForm((current) => ({ ...current, category: event.target.value as OperatingExpenseCategory }))}
                    disabled={loading}
                  >
                    {payoutCategoryOptions.map((category) => <option key={category.id} value={category.id}>{category.label}</option>)}
                  </select>
                </label>
                <label>
                  Amount (MMK)
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    inputMode="decimal"
                    value={payoutForm.amount}
                    onChange={(event) => setPayoutForm((current) => ({ ...current, amount: event.target.value }))}
                    placeholder="0"
                    disabled={loading}
                  />
                </label>
                <label className="cash-payout-wide">
                  Description
                  <input
                    maxLength={240}
                    value={payoutForm.description}
                    onChange={(event) => setPayoutForm((current) => ({ ...current, description: event.target.value }))}
                    placeholder="e.g. emergency delivery charge"
                    disabled={loading}
                  />
                </label>
                <label>
                  Reference
                  <input
                    maxLength={180}
                    value={payoutForm.reference}
                    onChange={(event) => setPayoutForm((current) => ({ ...current, reference: event.target.value }))}
                    placeholder="Voucher no."
                    disabled={loading}
                  />
                </label>
                <label>
                  Note
                  <input
                    maxLength={500}
                    value={payoutForm.note}
                    onChange={(event) => setPayoutForm((current) => ({ ...current, note: event.target.value }))}
                    placeholder="Optional detail"
                    disabled={loading}
                  />
                </label>
              </div>
              <div className="cash-payout-actions">
                <label className="cash-payout-confirm">
                  <input
                    type="checkbox"
                    checked={payoutForm.confirmed}
                    onChange={(event) => setPayoutForm((current) => ({ ...current, confirmed: event.target.checked }))}
                    disabled={loading}
                  />
                  <span>I confirm the cash has left this drawer.</span>
                </label>
                <button type="button" onClick={() => void recordPayout()} disabled={loading || !payoutForm.confirmed}>
                  <CircleDollarSign size={17} />
                  Record payout
                </button>
              </div>
              {payoutStatus && <p className="cash-payout-status">{payoutStatus}</p>}
              {drawerPayouts.length > 0 && (
                <div className="cash-payout-history">
                  <div className="cash-payout-history-heading">
                    <strong>Open-shift payouts</strong>
                    <span>Return cash here only after it is physically back in this drawer.</span>
                  </div>
                  <div className="cash-payout-list">
                    {drawerPayouts.map((payout) => (
                      <article key={payout.id} className="cash-payout-item">
                        <div>
                          <strong>{payout.description}</strong>
                          <span>{payoutCategoryLabel(payout.category)} · {formatDateTime(payout.createdAt)}</span>
                          {(payout.reference || payout.note) && <small>{[payout.reference, payout.note].filter(Boolean).join(" · ")}</small>}
                        </div>
                        <div className="cash-payout-item-actions">
                          <strong>-{formatMoney(payout.amount)}</strong>
                          {reversingPayoutId === payout.id ? (
                            <div className="cash-payout-reversal">
                              <input
                                value={payoutReturnReason}
                                onChange={(event) => setPayoutReturnReason(event.target.value)}
                                placeholder="Why was cash returned?"
                                maxLength={500}
                                disabled={loading}
                              />
                              <button type="button" onClick={() => void reversePayout(payout)} disabled={loading}>Confirm return</button>
                              <button
                                className="cash-payout-cancel"
                                type="button"
                                onClick={() => { setReversingPayoutId(""); setPayoutReturnReason(""); }}
                                disabled={loading}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              className="cash-payout-return"
                              type="button"
                              onClick={() => { setReversingPayoutId(payout.id); setPayoutReturnReason(""); setPayoutStatus(""); }}
                              disabled={loading}
                            >
                              Return cash
                            </button>
                          )}
                        </div>
                      </article>
                    ))}
                  </div>
                </div>
              )}
              </section>
            </details>
          )}
        </div>
      ) : retainedShiftId ? (
        <div className="cash-shift-retained">
          <div>
            <WifiOff size={18} />
            <span>The current shift is retained on this terminal. Reconnect before closing or reconciling it.</span>
          </div>
          <button type="button" onClick={() => void loadShift()} disabled={loading}>
            <RefreshCw size={17} />
            Check shift
          </button>
        </div>
      ) : (
        <div className="cash-shift-open-grid">
          <label>
            Opening float
            <input
              value={openingFloat}
              onChange={(event) => setOpeningFloat(event.target.value)}
              inputMode="decimal"
              placeholder="0"
              disabled={loading}
            />
          </label>
          <label>
            Opening note
            <input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Optional" disabled={loading} />
          </label>
          <button type="button" onClick={() => void openShift()} disabled={loading}>
            <Banknote size={18} />
            Open shift
          </button>
        </div>
      )}
      {lastClosedShift && (
        <button type="button" className="cash-shift-print-summary" onClick={printCloseSummary}>
          <Printer size={17} />
          Print latest close summary
        </button>
      )}
      {status && <p className="cash-shift-status">{status}</p>}
    </section>
  );
}
