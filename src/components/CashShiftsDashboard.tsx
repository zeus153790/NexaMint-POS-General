import { CircleCheck, Clock3, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { listStoreCashShifts } from "../services/cashShiftService";
import type { CashShift } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

interface CashShiftsDashboardProps {
  storeId: string;
  branchId?: string;
  terminalToken?: string;
}

export function CashShiftsDashboard({ storeId, branchId, terminalToken }: CashShiftsDashboardProps) {
  const [shifts, setShifts] = useState<CashShift[]>([]);
  const [includeClosed, setIncludeClosed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const refreshSequence = useRef(0);

  const refresh = useCallback(async (quiet = false) => {
    if (!storeId) return;
    const requestSequence = ++refreshSequence.current;
    if (!quiet) setLoading(true);
    try {
      const result = await listStoreCashShifts(storeId, { branchId, terminalToken, includeClosed });
      if (requestSequence !== refreshSequence.current) return;
      if (result.shifts) {
        setShifts(result.shifts);
        setError("");
      } else {
        setError(result.error ?? result.skippedReason ?? "Could not load cash shifts.");
      }
    } catch {
      if (requestSequence === refreshSequence.current) {
        setError("Could not load cash shifts. Check the connection and retry.");
      }
    } finally {
      if (requestSequence === refreshSequence.current) setLoading(false);
    }
  }, [branchId, includeClosed, storeId, terminalToken]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(true), 20000);
    const onFocus = () => void refresh(true);
    const onOnline = () => void refresh(true);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    window.addEventListener("nexamint:cash-shift-refresh", onFocus);
    return () => {
      refreshSequence.current += 1;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("nexamint:cash-shift-refresh", onFocus);
    };
  }, [refresh]);

  const activeCount = shifts.filter((shift) => shift.status === "open").length;
  const expectedCash = shifts
    .filter((shift) => shift.status === "open")
    .reduce((total, shift) => total + (shift.expectedCash ?? shift.openingFloat), 0);

  return (
    <section className="cash-shifts-dashboard" aria-label="Shop cash shifts">
      <header className="cash-shifts-toolbar">
        <div>
          <span className="section-eyebrow">Drawer control</span>
          <h2>Cash shifts</h2>
          <p>Shared shop status refreshes automatically. Each shift is closed from its assigned terminal.</p>
        </div>
        <div className="cash-shifts-actions">
          <div className="segmented-control" role="group" aria-label="Shift records">
            <button type="button" className={!includeClosed ? "active" : ""} onClick={() => setIncludeClosed(false)}>Open</button>
            <button type="button" className={includeClosed ? "active" : ""} onClick={() => setIncludeClosed(true)}>History</button>
          </div>
          <button className="secondary-button" type="button" onClick={() => void refresh()} disabled={loading}>
            <RefreshCw size={16} /> Refresh
          </button>
        </div>
      </header>

      <div className="cash-shifts-summary">
        <div><span>Open shifts</span><strong>{activeCount}</strong></div>
        <div><span>Expected cash in open drawers</span><strong>{formatMoney(expectedCash)}</strong></div>
      </div>

      {error && <p className="cash-shifts-error" role="alert">{error}</p>}
      {!error && shifts.length === 0 && (
        <div className="cash-shifts-empty">
          <CircleCheck size={22} />
          <div>
            <strong>{includeClosed ? "No shift history" : "No open shifts"}</strong>
            <span>{includeClosed ? "Closed shifts will appear here." : "A shift appears here as soon as a staff member opens a drawer."}</span>
          </div>
        </div>
      )}

      {shifts.length > 0 && (
        <div className="cash-shifts-list">
          {shifts.map((shift) => (
            <article className="cash-shift-record" key={shift.id}>
              <div className="cash-shift-record-status">
                {shift.status === "open" ? <Clock3 size={18} /> : <CircleCheck size={18} />}
                <span className={shift.status === "open" ? "is-open" : "is-closed"}>{shift.status === "open" ? "Open" : "Closed"}</span>
              </div>
              <div className="cash-shift-record-identity">
                <strong>{shift.cashierName}</strong>
                <span>{[shift.branchName, shift.terminalLabel].filter(Boolean).join(" · ")}</span>
              </div>
              <div className="cash-shift-record-time">
                <span>Started {formatDateTime(shift.openedAt)}</span>
                {shift.closedAt && <span>Closed {formatDateTime(shift.closedAt)}</span>}
              </div>
              <div className="cash-shift-record-amounts">
                <span>Expected <strong>{formatMoney(shift.expectedCash ?? shift.openingFloat)}</strong></span>
                {shift.countedCash !== undefined && <span>Counted <strong>{formatMoney(shift.countedCash)}</strong></span>}
                {shift.variance !== undefined && <span className={shift.variance === 0 ? "" : shift.variance < 0 ? "negative" : "positive"}>Variance <strong>{formatMoney(shift.variance)}</strong></span>}
              </div>
              {shift.note && <p className="cash-shift-record-note">{shift.note}</p>}
            </article>
          ))}
        </div>
      )}
      <p className="cash-shifts-updated">Updates every 20 seconds while this screen is open.</p>
    </section>
  );
}
