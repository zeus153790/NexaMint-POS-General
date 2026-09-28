import { Banknote, CircleCheck, CircleDollarSign, LockKeyhole, Printer, RefreshCw, WifiOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { closeCashShift, getActiveCashShift, openCashShift } from "../services/cashShiftService";
import { isSupabaseUuid } from "../services/catalogService";
import { getQueuedTransactions } from "../services/offlineQueue";
import { printBrowserCashShiftSummary } from "../services/receiptPrinter";
import { getReceiptSettings } from "../services/receiptSettings";
import { getCashierTerminalSession, saveCashierTerminalSession } from "../services/terminalSession";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import type { CashShift } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

const denominations = [20000, 10000, 5000, 1000, 500, 200, 100, 50];

function amountFrom(value: string) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : Number.NaN;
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
  const [note, setNote] = useState("");
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);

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
  const closingVariance = Number.isFinite(closingCash) ? closingCash - expectedCash : 0;
  const hasCountedCash = Boolean(countedCash.trim()) || denominations.some((denomination) => Boolean(cashCounts[denomination]?.trim()));
  const varianceNeedsNote = Math.abs(closingVariance) >= 1;

  const loadShift = useCallback(async () => {
    if (!supported || !terminalToken) {
      return;
    }
    setLoading(true);
    try {
      const result = await getActiveCashShift(storeId, terminalToken);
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
    } finally {
      setLoading(false);
    }
  }, [storeId, supported, terminalToken]);

  useEffect(() => {
    void loadShift();
  }, [loadShift]);

  useEffect(() => {
    const refresh = () => void loadShift();
    window.addEventListener("nexamint:cash-shift-refresh", refresh);
    return () => window.removeEventListener("nexamint:cash-shift-refresh", refresh);
  }, [loadShift]);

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
      } else {
        setStatus(result.error ?? result.skippedReason ?? "Could not close the cash shift.");
      }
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
          <div className="cash-shift-close-grid">
            <div className="cash-shift-metric">
              <span>Opening float</span>
              <strong>{formatMoney(shift.openingFloat)}</strong>
            </div>
            <div className="cash-shift-metric">
              <span>Expected cash</span>
              <strong>{formatMoney(expectedCash)}</strong>
            </div>
            <div className={`cash-shift-metric ${closingVariance === 0 ? "balanced" : closingVariance < 0 ? "short" : "over"}`}>
              <span>{closingVariance === 0 ? "Drawer balanced" : closingVariance < 0 ? "Short" : "Over"}</span>
              <strong>{formatMoney(Math.abs(closingVariance))}</strong>
            </div>
            <label>
              Counted cash
              <input
                value={countedCash}
                onChange={(event) => setCountedCash(event.target.value)}
                inputMode="decimal"
                placeholder={denominationTotal ? formatMoney(denominationTotal) : "Count drawer"}
                disabled={loading}
              />
            </label>
            <label>
              {varianceNeedsNote ? "Close note (required for variance)" : "Close note"}
              <input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Explain a variance if needed" disabled={loading} />
            </label>
            <button type="button" onClick={() => void closeShift()} disabled={loading}>
              <CircleDollarSign size={18} />
              Close shift
            </button>
          </div>

          <div className="cash-denomination-panel">
            <div>
              <strong>Count by denomination</strong>
              <span>Optional. The total fills the close-out automatically unless you type a different counted amount.</span>
            </div>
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
            <strong className="cash-denomination-total">Denomination total {formatMoney(denominationTotal)}</strong>
          </div>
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
