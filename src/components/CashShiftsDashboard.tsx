import { useLiveRefresh } from "../hooks/useLiveRefresh";
import { POS_REALTIME_EVENT, pollingIntervalMs, useRealtimeMode } from "../services/terminalRealtime";
import { CircleCheck, Clock3, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { listStoreCashShifts } from "../services/cashShiftService";
import type { CashShift } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";
import { useT } from "../i18n/language";

interface CashShiftsDashboardProps {
  storeId: string;
  branchId?: string;
  terminalToken?: string;
  /**
   * Plain-cashier privacy: their own history shows status/times/counted,
   * never expected cash or variance (blind count would be pointless if the
   * answer sat one tab away). Owner/manager keep the full figures.
   */
  hideExpected?: boolean;
}

export function CashShiftsDashboard({ storeId, branchId, terminalToken, hideExpected = false }: CashShiftsDashboardProps) {
  const t = useT();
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
        setError(result.error ?? result.skippedReason ?? t("shiftsDash.loadFailed"));
      }
    } catch {
      if (requestSequence === refreshSequence.current) {
        setError(t("shiftsDash.loadFailedRetry"));
      }
    } finally {
      if (requestSequence === refreshSequence.current) setLoading(false);
    }
  }, [branchId, includeClosed, storeId, t, terminalToken]);

  const realtimeMode = useRealtimeMode();
  useLiveRefresh(useCallback(() => refresh(true), [refresh]), {
    intervalMs: pollingIntervalMs(15000, 30000, realtimeMode)
  });
  useEffect(() => {
    const onEvent = () => void refresh(true);
    const handleRealtime = (event: Event) => {
      if ((event as CustomEvent<{ scope?: string }>).detail?.scope === "cash_shifts") {
        void refresh(true);
      }
    };
    window.addEventListener("nexamint:cash-shift-refresh", onEvent);
    window.addEventListener(POS_REALTIME_EVENT, handleRealtime);
    return () => {
      refreshSequence.current += 1;
      window.removeEventListener("nexamint:cash-shift-refresh", onEvent);
      window.removeEventListener(POS_REALTIME_EVENT, handleRealtime);
    };
  }, [refresh]);

  const activeCount = shifts.filter((shift) => shift.status === "open").length;
  const expectedCash = shifts
    .filter((shift) => shift.status === "open")
    .reduce((total, shift) => total + (shift.expectedCash ?? shift.openingFloat), 0);

  return (
    <section className="cash-shifts-dashboard" aria-label={t("shiftsDash.title")}>
      <header className="cash-shifts-toolbar">
        <div>
          <span className="section-eyebrow">{t("shiftsDash.eyebrow")}</span>
          <h2>{t("shiftsDash.title")}</h2>
          <p>{t("shiftsDash.hint")}</p>
        </div>
        <div className="cash-shifts-actions">
          <div className="segmented-control" role="group" aria-label={t("shiftsDash.title")}>
            <button type="button" className={!includeClosed ? "active" : ""} onClick={() => setIncludeClosed(false)}>{t("shiftsDash.open")}</button>
            <button type="button" className={includeClosed ? "active" : ""} onClick={() => setIncludeClosed(true)}>{t("shiftsDash.history")}</button>
          </div>
          <button className="secondary-button" type="button" onClick={() => void refresh()} disabled={loading}>
            <RefreshCw size={16} /> {t("common.refresh")}
          </button>
        </div>
      </header>

      <div className="cash-shifts-summary">
        <div><span>{t("shiftsDash.openShifts")}</span><strong>{activeCount}</strong></div>
        {!hideExpected && (
          <div><span>{t("shiftsDash.expectedInDrawers")}</span><strong>{formatMoney(expectedCash)}</strong></div>
        )}
      </div>

      {error && <p className="cash-shifts-error" role="alert">{error}</p>}
      {!error && shifts.length === 0 && (
        <div className="cash-shifts-empty">
          <CircleCheck size={22} />
          <div>
            <strong>{includeClosed ? t("shiftsDash.noHistory") : t("shiftsDash.noOpen")}</strong>
            <span>{includeClosed ? t("shiftsDash.closedAppear") : t("shiftsDash.openAppear")}</span>
          </div>
        </div>
      )}

      {shifts.length > 0 && (
        <div className="cash-shifts-list">
          {shifts.map((shift) => (
            <article className="cash-shift-record" key={shift.id}>
              <div className="cash-shift-record-status">
                {shift.status === "open" ? <Clock3 size={18} /> : <CircleCheck size={18} />}
                <span className={shift.status === "open" ? "is-open" : "is-closed"}>{shift.status === "open" ? t("shiftsDash.statusOpen") : t("shiftsDash.statusClosed")}</span>
              </div>
              <div className="cash-shift-record-identity">
                <strong>{shift.cashierName}</strong>
                <span>{[shift.branchName, shift.terminalLabel].filter(Boolean).join(" · ")}</span>
              </div>
              <div className="cash-shift-record-time">
                <span>{t("shiftsDash.started", { time: formatDateTime(shift.openedAt) })}</span>
                {shift.closedAt && <span>{t("shiftsDash.closedAt", { time: formatDateTime(shift.closedAt) })}</span>}
              </div>
              <div className="cash-shift-record-amounts">
                {!hideExpected && (
                  <span>{t("shiftsDash.expected")} <strong>{formatMoney(shift.expectedCash ?? shift.openingFloat)}</strong></span>
                )}
                {shift.countedCash !== undefined && <span>{t("shiftsDash.counted")} <strong>{formatMoney(shift.countedCash)}</strong></span>}
                {!hideExpected && shift.variance !== undefined && <span className={shift.variance === 0 ? "" : shift.variance < 0 ? "negative" : "positive"}>{t("shiftsDash.variance")} <strong>{formatMoney(shift.variance)}</strong></span>}
              </div>
              {shift.note && <p className="cash-shift-record-note">{shift.note}</p>}
            </article>
          ))}
        </div>
      )}
      <p className="cash-shifts-updated">{t("shiftsDash.updates")}</p>
    </section>
  );
}
