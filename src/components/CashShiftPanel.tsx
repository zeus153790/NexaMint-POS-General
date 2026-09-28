import { Banknote, CircleCheck, CircleDollarSign, LockKeyhole, RefreshCw, WifiOff } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { closeCashShift, getActiveCashShift, openCashShift } from "../services/cashShiftService";
import { isSupabaseUuid } from "../services/catalogService";
import { getQueuedTransactions } from "../services/offlineQueue";
import { getCashierTerminalSession, saveCashierTerminalSession } from "../services/terminalSession";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import type { CashShift } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

export function CashShiftPanel() {
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const activeClient = clients.find((client) => client.id === activeClientId);
  const storeId = activeClient?.storeId ?? "";
  const [shift, setShift] = useState<CashShift>();
  const [openingFloat, setOpeningFloat] = useState("");
  const [countedCash, setCountedCash] = useState("");
  const [note, setNote] = useState("");
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);

  const terminalSession = getCashierTerminalSession(storeId);
  const terminalToken = terminalSession?.token ?? "";
  const supported =
    sessionRole === "client" && isSupabaseConfigured && isSupabaseUuid(storeId) && Boolean(terminalToken);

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
    const amount = Number(openingFloat || 0);
    if (!Number.isFinite(amount) || amount < 0) {
      setStatus("Opening float must be zero or greater.");
      return;
    }
    setLoading(true);
    try {
      const result = await openCashShift(storeId, terminalSession.token, amount, note);
      if (result.shift) {
        setShift(result.shift);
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
    const amount = Number(countedCash);
    if (!Number.isFinite(amount) || amount < 0) {
      setStatus("Enter the cash counted in the drawer.");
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
      setStatus("Could not verify the offline queue. Keep this shift open and retry after the terminal storage is available.");
      return;
    }

    setLoading(true);
    try {
      const result = await closeCashShift(storeId, shift.id, terminalSession.token, amount, note);
      if (result.shift) {
        saveCashierTerminalSession({ ...terminalSession, activeShiftId: undefined });
        setStatus(`Shift closed. Variance ${formatMoney(result.shift.variance ?? 0)}.`);
        setShift(undefined);
        setCountedCash("");
        setNote("");
      } else {
        setStatus(result.error ?? result.skippedReason ?? "Could not close the cash shift.");
      }
    } finally {
      setLoading(false);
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
        <div className="cash-shift-close-grid">
          <div className="cash-shift-metric">
            <span>Opening float</span>
            <strong>{formatMoney(shift.openingFloat)}</strong>
          </div>
          <div className="cash-shift-metric">
            <span>Expected cash</span>
            <strong>{formatMoney(shift.expectedCash ?? shift.openingFloat)}</strong>
          </div>
          <label>
            Counted cash
            <input
              value={countedCash}
              onChange={(event) => setCountedCash(event.target.value)}
              inputMode="decimal"
              placeholder="Count drawer"
              disabled={loading}
            />
          </label>
          <label>
            Close note
            <input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Optional" disabled={loading} />
          </label>
          <button type="button" onClick={() => void closeShift()} disabled={loading}>
            <CircleDollarSign size={18} />
            Close shift
          </button>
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
      {status && <p className="cash-shift-status">{status}</p>}
    </section>
  );
}
