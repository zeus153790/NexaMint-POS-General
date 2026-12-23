import { Banknote, CircleCheck, CircleDollarSign, LockKeyhole, Printer, RefreshCw, WifiOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLiveRefresh } from "../hooks/useLiveRefresh";
import { POS_REALTIME_EVENT, pollingIntervalMs, useRealtimeMode } from "../services/terminalRealtime";
import {
  closeCashShift,
  closeOwnerCashShift,
  getActiveCashShift,
  getActiveOwnerCashShift,
  openOwnerCashShift,
  type OwnerCashShift,
  listCashDrawerCashIns,
  listCashDrawerExpenses,
  openCashShift,
  recordCashDrawerCashIn,
  recordCashDrawerExpense,
  reverseCashDrawerExpense,
  type CashDrawerCashIn,
  type CashDrawerExpense
} from "../services/cashShiftService";
import { shouldRevealExpected } from "../utils/cashCount";
import { isSupabaseUuid } from "../services/catalogService";
import { getQueuedTransactions } from "../services/offlineQueue";
import { printBrowserCashShiftSummary } from "../services/receiptPrinter";
import { getReceiptSettings } from "../services/receiptSettings";
import { getCashierTerminalSession, saveCashierTerminalSession } from "../services/terminalSession";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import type { CashShift, OperatingExpenseCategory } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";
import { useT, type Translator } from "../i18n/language";
import type { StringKey } from "../i18n/strings";

const denominations = [20000, 10000, 5000, 1000, 500, 200, 100, 50];

const payoutCategoryOptions: Array<{ id: OperatingExpenseCategory; labelKey: StringKey }> = [
  { id: "rent", labelKey: "payout.catRent" },
  { id: "staff", labelKey: "payout.catStaff" },
  { id: "utilities", labelKey: "payout.catUtilities" },
  { id: "transport", labelKey: "payout.catTransport" },
  { id: "supplies", labelKey: "payout.catSupplies" },
  { id: "marketing", labelKey: "payout.catMarketing" },
  { id: "repairs", labelKey: "payout.catRepairs" },
  { id: "tax_fees", labelKey: "payout.catTaxFees" },
  { id: "other", labelKey: "payout.catOther" }
];

function amountFrom(value: string) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : Number.NaN;
}

function payoutCategoryLabel(category: OperatingExpenseCategory, t: Translator) {
  const option = payoutCategoryOptions.find((candidate) => candidate.id === category);
  return option ? t(option.labelKey) : category;
}

export function CashShiftPanel() {
  const t = useT();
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
  const [cashInForm, setCashInForm] = useState({ amount: "", description: "", reference: "", confirmed: false });
  const [cashIns, setCashIns] = useState<CashDrawerCashIn[]>([]);
  const [cashInStatus, setCashInStatus] = useState("");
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
  // Blind count: expected/variance stay hidden until a count is entered.
  const revealExpected = shouldRevealExpected(countedCash, cashCounts);
  const varianceNeedsNote = closingVariance !== undefined && Math.abs(closingVariance) >= 1;
  const isManagerTerminal = terminalSession?.cashierRole === "manager";
  const managerCanRecordPayout = Boolean(shift && isManagerTerminal);

  const loadPayouts = useCallback(async () => {
    if (!supported || !terminalToken || !isManagerTerminal) {
      setDrawerPayouts([]);
      return;
    }

    const [result, cashInResult] = await Promise.all([
      listCashDrawerExpenses(storeId, terminalToken),
      listCashDrawerCashIns(storeId, terminalToken)
    ]);
    if (cashInResult.cashIns) setCashIns(cashInResult.cashIns);
    if (result.payouts) {
      setDrawerPayouts(result.payouts);
      return;
    }

    setDrawerPayouts([]);
    if (result.error || result.skippedReason) {
      setPayoutStatus(result.error ?? result.skippedReason ?? t("payout.loadFailed"));
    }
  }, [isManagerTerminal, storeId, supported, t, terminalToken]);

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
            ? t("shift.refreshFailedRetained")
            : result.error.includes("get_active_cash_shift")
              ? t("shift.applyMigration")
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
        setStatus(t("shift.refreshFailed"));
      }
    } finally {
      if (requestSequence === shiftLoadSequence.current) {
        setLoading(false);
      }
    }
  }, [storeId, supported, t, terminalToken]);

  useEffect(() => {
    void loadShift();
  }, [loadShift]);

  // Cross-device: another till opening/closing/paying out of this shift
  // appears immediately via realtime when live (poll relaxes to 30s), or
  // within 15s by polling; pauses while hidden.
  const realtimeMode = useRealtimeMode();
  useLiveRefresh(useCallback(() => loadShift(true), [loadShift]), {
    intervalMs: pollingIntervalMs(15000, 30000, realtimeMode),
    runImmediately: false
  });
  useEffect(() => {
    const refresh = () => void loadShift(true);
    const handleRealtime = (event: Event) => {
      if ((event as CustomEvent<{ scope?: string }>).detail?.scope === "cash_shifts") {
        void loadShift(true);
      }
    };
    window.addEventListener("nexamint:cash-shift-refresh", refresh);
    window.addEventListener(POS_REALTIME_EVENT, handleRealtime);
    return () => {
      shiftLoadSequence.current += 1;
      window.removeEventListener("nexamint:cash-shift-refresh", refresh);
      window.removeEventListener(POS_REALTIME_EVENT, handleRealtime);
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
      setStatus(t("shift.openingFloatInvalid"));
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
        setStatus(t("shift.opened"));
        window.dispatchEvent(new Event("nexamint:cash-shift-refresh"));
      } else {
        setStatus(result.error ?? result.skippedReason ?? t("shift.openFailed"));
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
      setStatus(t("shift.enterCountedCash"));
      return;
    }
    if (varianceNeedsNote && !note.trim()) {
      setStatus(t("shift.varianceNoteRequired"));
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
        setStatus(t("shift.syncBeforeClose", { count: unsyncedTransactions.length }));
        return;
      }
    } catch {
      setStatus(t("shift.queueCheckFailed"));
      return;
    }

    setLoading(true);
    try {
      const result = await closeCashShift(storeId, shift.id, terminalSession.token, amount, note);
      if (result.shift) {
        saveCashierTerminalSession({ ...terminalSession, activeShiftId: undefined });
        setLastClosedShift(result.shift);
        setStatus(result.shift.variance === 0 ? t("shift.closedBalanced") : t("shift.closedVariance", { amount: formatMoney(result.shift.variance ?? 0) }));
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
        setStatus(result.error ?? result.skippedReason ?? t("shift.closeFailed"));
      }
    } finally {
      setLoading(false);
    }
  };

  const recordPayout = async () => {
    if (!shift || terminalSession.cashierRole !== "manager") {
      setPayoutStatus(t("payout.managerRequired"));
      return;
    }

    const amount = amountFrom(payoutForm.amount);
    if (!payoutForm.description.trim() || !Number.isFinite(amount) || amount <= 0) {
      setPayoutStatus(t("payout.descriptionAmountRequired"));
      return;
    }
    if (!payoutForm.confirmed) {
      setPayoutStatus(t("payout.confirmRequired"));
      return;
    }
    if (amount - expectedCash > 0.009) {
      // Blind count: never print the expected figure here.
      setPayoutStatus(t("payout.moreThanExpected", { amount: t("shift.expectedHidden") }));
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
        setPayoutStatus(result.error ?? result.skippedReason ?? t("payout.recordFailed"));
        return;
      }

      setPayoutForm({ category: "other", description: "", amount: "", reference: "", note: "", confirmed: false });
      await Promise.all([loadShift(true), loadPayouts()]);
      setPayoutStatus(t("payout.recorded", { amount: t("shift.expectedHidden") }));
    } finally {
      setLoading(false);
    }
  };

  const recordCashIn = async () => {
    if (!shift || terminalSession.cashierRole !== "manager") {
      setCashInStatus(t("cashIn.managerRequired"));
      return;
    }
    const amount = amountFrom(cashInForm.amount);
    if (!cashInForm.description.trim() || !Number.isFinite(amount) || amount <= 0) {
      setCashInStatus(t("cashIn.invalid"));
      return;
    }
    if (!cashInForm.confirmed) {
      setCashInStatus(t("cashIn.confirmRequired"));
      return;
    }
    setLoading(true);
    try {
      const result = await recordCashDrawerCashIn(storeId, terminalSession.token, {
        amount,
        description: cashInForm.description,
        reference: cashInForm.reference
      });
      if (result.error || result.skippedReason) {
        setCashInStatus(t("cashIn.failed", { message: result.error ?? result.skippedReason ?? "" }));
        return;
      }
      setCashInForm({ amount: "", description: "", reference: "", confirmed: false });
      setCashInStatus(t("cashIn.recorded"));
      await loadPayouts();
      await loadShift(true);
    } finally {
      setLoading(false);
    }
  };

  const reversePayout = async (payout: CashDrawerExpense) => {
    if (!shift || terminalSession.cashierRole !== "manager") {
      setPayoutStatus(t("payout.managerRequiredReturn"));
      return;
    }
    if (!payoutReturnReason.trim()) {
      setPayoutStatus(t("payout.returnReasonRequired"));
      return;
    }

    setLoading(true);
    setPayoutStatus("");
    try {
      const result = await reverseCashDrawerExpense(storeId, terminalSession.token, payout.id, payoutReturnReason);
      if (result.error || result.skippedReason || !result.expenseId) {
        setPayoutStatus(result.error ?? result.skippedReason ?? t("payout.reverseFailed"));
        return;
      }

      await Promise.all([loadShift(true), loadPayouts()]);
      setReversingPayoutId("");
      setPayoutReturnReason("");
      setPayoutStatus(t("payout.returnRecorded", { amount: t("shift.expectedHidden") }));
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
      setStatus(error instanceof Error ? error.message : t("shift.printSummaryFailed"));
    }
  };

  return (
    <section className="cash-shift-panel" aria-label={t("shift.title")}>
      <div className="cash-shift-heading">
        {hasActiveShift ? <CircleCheck size={20} /> : <LockKeyhole size={20} />}
        <div>
          <strong>{hasActiveShift ? t("shift.active") : t("shift.open")}</strong>
          <span>
            {shift
              ? t("shift.openedBy", { name: shift.cashierName, time: formatDateTime(shift.openedAt) })
              : retainedShiftId
                ? t("shift.reconnecting")
                : t("shift.openDrawerHint")}
          </span>
        </div>
      </div>

      {shift ? (
        <div className="cash-shift-close-workspace">
          <div className="cash-shift-active-summary">
            <div className="cash-shift-close-grid">
            <div className="cash-shift-metric">
              <span>{t("shift.openingFloat")}</span>
              <strong>{formatMoney(shift.openingFloat)}</strong>
            </div>
            <div className="cash-shift-metric">
              <span>{t("shift.expectedCash")}</span>
              <strong>{revealExpected ? formatMoney(expectedCash) : t("shift.expectedHidden")}</strong>
            </div>
            </div>
            <button className="cash-shift-close-toggle" type="button" onClick={() => setCloseFormOpen((open) => !open)} disabled={loading}>
              <CircleDollarSign size={18} />
              {closeFormOpen ? t("shift.cancelClose") : t("shift.closeShift")}
            </button>
          </div>

          {closeFormOpen && (
            <div className="cash-shift-close-form">
              <div>
                <strong>{t("shift.countDrawerTitle")}</strong>
                <span>{t("shift.countDrawerHint")} {t("shift.blindCountHint")}</span>
              </div>
              <div className="cash-shift-close-inputs">
                <label>
                  {t("shift.countedCash")}
                  <input
                    value={countedCash}
                    onChange={(event) => setCountedCash(event.target.value)}
                    inputMode="decimal"
                    placeholder={denominationTotal ? String(denominationTotal) : t("shift.enterDrawerTotal")}
                    disabled={loading}
                  />
                </label>
                <label>
                  {varianceNeedsNote ? t("shift.closeNoteRequired") : t("shift.closeNote")}
                  <input value={note} onChange={(event) => setNote(event.target.value)} placeholder={t("shift.closeNotePlaceholder")} disabled={loading} />
                </label>
                {revealExpected && closingVariance !== undefined && (
                  <div className={`cash-shift-variance ${closingVariance === 0 ? "balanced" : closingVariance < 0 ? "short" : "over"}`}>
                    <span>{closingVariance === 0 ? t("shift.drawerBalanced") : closingVariance < 0 ? t("shift.short") : t("shift.over")}</span>
                    <strong>{formatMoney(Math.abs(closingVariance))}</strong>
                  </div>
                )}
              </div>
              <details className="cash-denomination-panel">
                <summary>
                  <span>{t("shift.countByDenomination")}</span>
                  <strong>{formatMoney(denominationTotal)}</strong>
                </summary>
                <p>{t("shift.denominationHint")}</p>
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
                <button type="button" className="secondary-button" onClick={() => setCloseFormOpen(false)} disabled={loading}>{t("shift.keepOpen")}</button>
                <button type="button" onClick={() => void closeShift()} disabled={loading || !hasCountedCash}>
                  <CircleDollarSign size={18} /> {t("shift.confirmClose")}
                </button>
              </div>
            </div>
          )}

          {managerCanRecordPayout && (
            <details className="cash-payout-disclosure">
              <summary>
                <CircleDollarSign size={18} />
                <span><strong>{t("payout.title")}</strong><small>{t("payout.hint")}</small></span>
              </summary>
              <section className="cash-payout-panel" aria-label={t("payout.managerTitle")}>
              <div className="cash-payout-heading">
                <CircleDollarSign size={18} />
                <div>
                  <strong>{t("payout.managerTitle")}</strong>
                  <span>{t("payout.managerHint")}</span>
                </div>
              </div>
              <div className="cash-payout-fields">
                <label>
                  {t("payout.category")}
                  <select
                    value={payoutForm.category}
                    onChange={(event) => setPayoutForm((current) => ({ ...current, category: event.target.value as OperatingExpenseCategory }))}
                    disabled={loading}
                  >
                    {payoutCategoryOptions.map((category) => <option key={category.id} value={category.id}>{t(category.labelKey)}</option>)}
                  </select>
                </label>
                <label>
                  {t("payout.amount")}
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
                  {t("payout.description")}
                  <input
                    maxLength={240}
                    value={payoutForm.description}
                    onChange={(event) => setPayoutForm((current) => ({ ...current, description: event.target.value }))}
                    placeholder={t("payout.descriptionPlaceholder")}
                    disabled={loading}
                  />
                </label>
                <label>
                  {t("payout.reference")}
                  <input
                    maxLength={180}
                    value={payoutForm.reference}
                    onChange={(event) => setPayoutForm((current) => ({ ...current, reference: event.target.value }))}
                    placeholder={t("payout.referencePlaceholder")}
                    disabled={loading}
                  />
                </label>
                <label>
                  {t("payout.note")}
                  <input
                    maxLength={500}
                    value={payoutForm.note}
                    onChange={(event) => setPayoutForm((current) => ({ ...current, note: event.target.value }))}
                    placeholder={t("payout.notePlaceholder")}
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
                  <span>{t("payout.confirmLeftDrawer")}</span>
                </label>
                <button type="button" onClick={() => void recordPayout()} disabled={loading || !payoutForm.confirmed}>
                  <CircleDollarSign size={17} />
                  {t("payout.record")}
                </button>
              </div>
              {payoutStatus && <p className="cash-payout-status">{payoutStatus}</p>}
              {drawerPayouts.length > 0 && (
                <div className="cash-payout-history">
                  <div className="cash-payout-history-heading">
                    <strong>{t("payout.openShiftPayouts")}</strong>
                    <span>{t("payout.returnHint")}</span>
                  </div>
                  <div className="cash-payout-list">
                    {drawerPayouts.map((payout) => (
                      <article key={payout.id} className="cash-payout-item">
                        <div>
                          <strong>{payout.description}</strong>
                          <span>{payoutCategoryLabel(payout.category, t)} · {formatDateTime(payout.createdAt)}</span>
                          {(payout.reference || payout.note) && <small>{[payout.reference, payout.note].filter(Boolean).join(" · ")}</small>}
                        </div>
                        <div className="cash-payout-item-actions">
                          <strong>-{formatMoney(payout.amount)}</strong>
                          {reversingPayoutId === payout.id ? (
                            <div className="cash-payout-reversal">
                              <input
                                value={payoutReturnReason}
                                onChange={(event) => setPayoutReturnReason(event.target.value)}
                                placeholder={t("payout.whyReturned")}
                                maxLength={500}
                                disabled={loading}
                              />
                              <button type="button" onClick={() => void reversePayout(payout)} disabled={loading}>{t("payout.confirmReturn")}</button>
                              <button
                                className="cash-payout-cancel"
                                type="button"
                                onClick={() => { setReversingPayoutId(""); setPayoutReturnReason(""); }}
                                disabled={loading}
                              >
                                {t("common.cancel")}
                              </button>
                            </div>
                          ) : (
                            <button
                              className="cash-payout-return"
                              type="button"
                              onClick={() => { setReversingPayoutId(payout.id); setPayoutReturnReason(""); setPayoutStatus(""); }}
                              disabled={loading}
                            >
                              {t("payout.returnCash")}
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

          {managerCanRecordPayout && (
            <details className="cash-payout-disclosure">
              <summary>
                <CircleDollarSign size={18} />
                <span><strong>{t("cashIn.title")}</strong><small>{t("cashIn.hint")}</small></span>
              </summary>
              <section className="cash-payout-panel" aria-label={t("cashIn.title")}>
                <div className="cash-payout-fields">
                  <label>
                    {t("cashIn.amount")}
                    <input type="number" min="0" step="0.01" inputMode="decimal" value={cashInForm.amount}
                      onChange={(event) => setCashInForm((current) => ({ ...current, amount: event.target.value }))}
                      placeholder="0" disabled={loading} />
                  </label>
                  <label className="cash-payout-wide">
                    {t("cashIn.description")}
                    <input maxLength={240} value={cashInForm.description}
                      onChange={(event) => setCashInForm((current) => ({ ...current, description: event.target.value }))}
                      placeholder={t("cashIn.descriptionPlaceholder")} disabled={loading} />
                  </label>
                  <label>
                    {t("cashIn.reference")}
                    <input maxLength={180} value={cashInForm.reference}
                      onChange={(event) => setCashInForm((current) => ({ ...current, reference: event.target.value }))}
                      disabled={loading} />
                  </label>
                </div>
                <div className="cash-payout-actions">
                  <label className="cash-payout-confirm">
                    <input type="checkbox" checked={cashInForm.confirmed}
                      onChange={(event) => setCashInForm((current) => ({ ...current, confirmed: event.target.checked }))}
                      disabled={loading} />
                    <span>{t("cashIn.confirmAdded")}</span>
                  </label>
                  <button type="button" onClick={() => void recordCashIn()} disabled={loading || !cashInForm.confirmed}>
                    <CircleDollarSign size={17} /> {t("cashIn.record")}
                  </button>
                </div>
                {cashInStatus && <p className="cash-payout-status">{cashInStatus}</p>}
                {cashIns.length > 0 && (
                  <div className="cash-payout-history">
                    <div className="cash-payout-history-heading">
                      <strong>{t("cashIn.listTitle")}</strong>
                    </div>
                    <div className="cash-payout-list">
                      {cashIns.map((cashIn) => (
                        <article key={cashIn.id} className="cash-payout-item">
                          <div>
                            <strong>{cashIn.description}</strong>
                            <span>{formatDateTime(cashIn.createdAt)}{cashIn.reference ? ` · ${cashIn.reference}` : ""}</span>
                          </div>
                          <strong>+{formatMoney(cashIn.amount)}</strong>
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
            <span>{t("shift.retained")}</span>
          </div>
          <button type="button" onClick={() => void loadShift()} disabled={loading}>
            <RefreshCw size={17} />
            {t("shift.checkShift")}
          </button>
        </div>
      ) : (
        <div className="cash-shift-open-grid">
          <label>
            {t("shift.openingFloat")}
            <input
              value={openingFloat}
              onChange={(event) => setOpeningFloat(event.target.value)}
              inputMode="decimal"
              placeholder="0"
              disabled={loading}
            />
          </label>
          <label>
            {t("shift.openingNote")}
            <input value={note} onChange={(event) => setNote(event.target.value)} placeholder={t("common.optional")} disabled={loading} />
          </label>
          <button type="button" onClick={() => void openShift()} disabled={loading}>
            <Banknote size={18} />
            {t("shift.openShift")}
          </button>
        </div>
      )}
      {lastClosedShift && (
        <button type="button" className="cash-shift-print-summary" onClick={printCloseSummary}>
          <Printer size={17} />
          {t("shift.printCloseSummary")}
        </button>
      )}
      {status && <p className="cash-shift-status">{status}</p>}
    </section>
  );
}

/**
 * Tiny shift status chip for the Sell screen (compact redesign). The full
 * panel lives in the Shift tab; Sell only answers "is my drawer open?" and
 * links there. Expected cash is never shown here (blind-count privacy).
 */
export function ShiftChip({ onOpenShift }: { onOpenShift: () => void }) {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const storeId = clients.find((client) => client.id === activeClientId)?.storeId ?? "";
  const terminalSession = getCashierTerminalSession(storeId);
  const terminalToken = terminalSession?.token ?? "";
  const branches = usePOSStore((state) => state.branches);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const ownerBranchId = branches.find((branch) => branch.id === activeBranchId && branch.isActive)?.id
    ?? branches.find((branch) => branch.isActive)?.id;
  const isOwner = sessionRole === "shop_owner";
  const supported =
    isSupabaseConfigured && isSupabaseUuid(storeId) &&
    (isOwner || (sessionRole === "client" && Boolean(terminalToken)));
  const [status, setStatus] = useState<"checking" | "open" | "closed">(
    terminalSession?.activeShiftId ? "open" : "checking"
  );
  const [cashierName, setCashierName] = useState("");

  const refresh = useCallback(async () => {
    if (!supported) return;
    try {
      if (isOwner) {
        const ownerResult = await getActiveOwnerCashShift(storeId, ownerBranchId);
        if ("unavailable" in ownerResult && ownerResult.unavailable) {
          setStatus("checking");
          return;
        }
        setStatus(ownerResult.shift ? "open" : "closed");
        setCashierName(ownerResult.shift ? t("shift.ownerTitle") : "");
        return;
      }
      const result = await getActiveCashShift(storeId, terminalToken);
      if (result.error) {
        // Keep the retained-shift answer rather than flashing a warning.
        setStatus(getCashierTerminalSession(storeId)?.activeShiftId ? "open" : "checking");
        return;
      }
      setStatus(result.shift ? "open" : "closed");
      setCashierName(result.shift?.cashierName ?? "");
    } catch {
      setStatus(getCashierTerminalSession(storeId)?.activeShiftId ? "open" : "checking");
    }
  }, [storeId, supported, terminalToken, isOwner, ownerBranchId, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  const realtimeMode = useRealtimeMode();
  useLiveRefresh(refresh, {
    intervalMs: pollingIntervalMs(30000, 60000, realtimeMode),
    runImmediately: false
  });
  useEffect(() => {
    const onRefresh = () => void refresh();
    const onRealtime = (event: Event) => {
      if ((event as CustomEvent<{ scope?: string }>).detail?.scope === "cash_shifts") {
        void refresh();
      }
    };
    window.addEventListener("nexamint:cash-shift-refresh", onRefresh);
    window.addEventListener(POS_REALTIME_EVENT, onRealtime);
    return () => {
      window.removeEventListener("nexamint:cash-shift-refresh", onRefresh);
      window.removeEventListener(POS_REALTIME_EVENT, onRealtime);
    };
  }, [refresh]);

  if (sessionRole !== "client" && !isOwner) {
    return null;
  }

  const isOpen = status === "open";
  const isClosed = status === "closed";
  return (
    <button
      type="button"
      className={`shift-chip ${isOpen ? "is-open" : isClosed ? "is-closed" : "is-checking"}`}
      onClick={onOpenShift}
      aria-label={isClosed ? t("shift.chipOpenCta") : t("shift.chipView")}
    >
      {isOpen ? <CircleCheck size={16} /> : <LockKeyhole size={16} />}
      <span className="shift-chip-label">
        {isOpen
          ? cashierName
            ? `${t("shift.chipOpen")} · ${cashierName}`
            : t("shift.chipOpen")
          : isClosed
            ? t("shift.chipClosed")
            : t("shift.chipChecking")}
      </span>
      <strong>{isClosed ? t("shift.chipOpenCta") : t("shift.chipView")}</strong>
    </button>
  );
}

/**
 * Owner cash shift panel (Batch C): open/close the owner's own shift so
 * owner selling counts cash separately from cashier drawers. Expected
 * cash is shown to the owner (it is their drawer; blind count is a
 * cashier control).
 */
export function OwnerShiftPanel() {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const branches = usePOSStore((state) => state.branches);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const storeId = clients.find((client) => client.id === activeClientId)?.storeId ?? "";
  const branchId = branches.find((branch) => branch.id === activeBranchId && branch.isActive)?.id
    ?? branches.find((branch) => branch.isActive)?.id;
  const [shift, setShift] = useState<OwnerCashShift>();
  const [unavailable, setUnavailable] = useState(false);
  const [openingFloat, setOpeningFloat] = useState("");
  const [countedCash, setCountedCash] = useState("");
  const [closeOpen, setCloseOpen] = useState(false);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    if (sessionRole !== "shop_owner" || !isSupabaseConfigured || !isSupabaseUuid(storeId)) return;
    const result = await getActiveOwnerCashShift(storeId, branchId);
    if ("unavailable" in result && result.unavailable) {
      setUnavailable(true);
      return;
    }
    setUnavailable(false);
    setShift(result.shift);
  }, [branchId, sessionRole, storeId]);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    const refresh = () => void load();
    window.addEventListener("nexamint:cash-shift-refresh", refresh);
    return () => window.removeEventListener("nexamint:cash-shift-refresh", refresh);
  }, [load]);

  if (sessionRole !== "shop_owner" || !isSupabaseConfigured || !isSupabaseUuid(storeId)) {
    return null;
  }

  const openShift = async () => {
    const amount = amountFrom(openingFloat || "0");
    if (!Number.isFinite(amount) || amount < 0) {
      setStatus(t("shift.openingFloatInvalid"));
      return;
    }
    setLoading(true);
    setStatus("");
    try {
      const result = await openOwnerCashShift(storeId, branchId, amount);
      if ("unavailable" in result && result.unavailable) {
        setUnavailable(true);
        setStatus(t("shift.ownerUnavailable"));
        return;
      }
      if (result.error || !result.shift) {
        setStatus(result.error ?? t("shift.ownerOpenFailed"));
        return;
      }
      setShift(result.shift);
      setStatus(t("shift.ownerOpened"));
      window.dispatchEvent(new Event("nexamint:cash-shift-refresh"));
    } finally {
      setLoading(false);
    }
  };

  const closeShift = async () => {
    if (!shift) return;
    const counted = amountFrom(countedCash);
    if (!Number.isFinite(counted) || counted < 0) {
      setStatus(t("shift.enterCountedCash"));
      return;
    }
    setLoading(true);
    setStatus("");
    try {
      const result = await closeOwnerCashShift(storeId, shift.id, counted);
      if ("unavailable" in result && result.unavailable) {
        setUnavailable(true);
        setStatus(t("shift.ownerUnavailable"));
        return;
      }
      if (result.error || !result.result) {
        setStatus(result.error ?? t("shift.ownerCloseFailed"));
        return;
      }
      setShift(undefined);
      setCloseOpen(false);
      setCountedCash("");
      setStatus(
        t("shift.ownerClosed", {
          expected: formatMoney(result.result.expectedCash),
          counted: formatMoney(result.result.countedCash),
          variance: formatMoney(result.result.variance)
        })
      );
      window.dispatchEvent(new Event("nexamint:cash-shift-refresh"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="cash-shift-panel owner-shift-panel" aria-label={t("shift.ownerTitle")}>
      <div className="cash-shift-heading">
        {shift ? <CircleCheck size={20} /> : <LockKeyhole size={20} />}
        <div>
          <strong>{t("shift.ownerTitle")}</strong>
          <span>{t("shift.ownerHint")}</span>
        </div>
      </div>
      {unavailable ? (
        <p role="status">{t("shift.ownerUnavailable")}</p>
      ) : shift ? (
        <>
          <p>
            {t("shift.openedBy", {
              name: shift.branchName ?? t("shift.ownerTitle"),
              time: formatDateTime(shift.openedAt)
            })}
          </p>
          <p>
            {t("shift.ownerExpected")}: <strong>{formatMoney(shift.expectedCash ?? shift.openingFloat)}</strong>
          </p>
          {!closeOpen ? (
            <button type="button" onClick={() => setCloseOpen(true)} disabled={loading}>
              {t("shift.ownerClose")}
            </button>
          ) : (
            <div className="sell-sheet-fields">
              <label>
                <span>{t("shift.countedCash")}</span>
                <input
                  value={countedCash}
                  onChange={(event) => setCountedCash(event.target.value)}
                  inputMode="numeric"
                  placeholder={t("shift.enterDrawerTotal")}
                />
              </label>
              <div>
                <button type="button" onClick={() => setCloseOpen(false)} disabled={loading}>
                  {t("shift.keepOpen")}
                </button>
                <button
                  type="button"
                  onClick={() => void closeShift()}
                  disabled={loading || !countedCash.trim()}
                >
                  {t("shift.ownerConfirmClose")}
                </button>
              </div>
            </div>
          )}
        </>
      ) : (
        <div className="sell-sheet-fields">
          <label>
            <span>{t("shift.openingFloat")}</span>
            <input
              value={openingFloat}
              onChange={(event) => setOpeningFloat(event.target.value)}
              inputMode="numeric"
              placeholder="0"
            />
          </label>
          <button type="button" onClick={() => void openShift()} disabled={loading}>
            {t("shift.ownerOpen")}
          </button>
        </div>
      )}
      {status && <p role="status">{status}</p>}
    </section>
  );
}
