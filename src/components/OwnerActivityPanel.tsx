import { useCallback, useEffect, useState } from "react";
import { useT } from "../i18n/language";
import type { StringKey } from "../i18n/strings";
import {
  listClientErrorReports,
  listPosAuditLog,
  listPosReturns,
  type ActivityFilter,
  type ClientErrorEntry,
  type PosAuditEntry,
  type PosReturnEntry
} from "../services/activityService";
import { isSupabaseUuid } from "../services/catalogService";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import { formatDateTime, formatMoney } from "../utils/currency";

const FILTERS: { id: ActivityFilter; labelKey: StringKey }[] = [
  { id: "all", labelKey: "activity.filterAll" },
  { id: "price", labelKey: "activity.filterPrice" },
  { id: "staff", labelKey: "activity.filterStaff" },
  { id: "terminal", labelKey: "activity.filterTerminal" },
  { id: "returns", labelKey: "activity.filterReturns" },
  { id: "errors", labelKey: "activity.filterErrors" }
];

const ACTION_LABEL_KEYS: Record<string, StringKey> = {
  price_changed: "activity.action.price_changed",
  cost_changed: "activity.action.cost_changed",
  staff_created: "activity.action.staff_created",
  staff_pin_changed: "activity.action.staff_pin_changed",
  staff_role_changed: "activity.action.staff_role_changed",
  staff_activated: "activity.action.staff_activated",
  staff_deactivated: "activity.action.staff_deactivated",
  staff_branch_assigned: "activity.action.staff_branch_assigned",
  staff_branch_removed: "activity.action.staff_branch_removed",
  terminal_registered: "activity.action.terminal_registered",
  terminal_revoked: "activity.action.terminal_revoked",
  ambiguous_pin_login: "activity.action.ambiguous_pin_login"
};

/** "price: 1000 → 1200" style detail from before/after JSON, values only. */
function auditDetail(entry: PosAuditEntry): string {
  if (entry.action === "ambiguous_pin_login") return "";
  const keys = new Set([
    ...Object.keys(entry.beforeData ?? {}),
    ...Object.keys(entry.afterData ?? {})
  ]);
  const parts: string[] = [];
  for (const key of keys) {
    if (key.endsWith("_id") || key === "pin_set") continue;
    const before = entry.beforeData?.[key];
    const after = entry.afterData?.[key];
    if (before !== undefined && after !== undefined && before !== after) {
      parts.push(`${key}: ${String(before)} → ${String(after)}`);
    } else if (after !== undefined) {
      parts.push(`${key}: ${String(after)}`);
    } else if (before !== undefined) {
      parts.push(`${key}: ${String(before)}`);
    }
  }
  return parts.join(" · ");
}

/**
 * Owner Activity view (Batch S2): one filterable list over the POS audit
 * log (price/cost, staff PIN/role/branch, terminals), the returns list,
 * and client error reports. Read-only; feature-detects the S2 migration.
 */
export function OwnerActivityPanel() {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const storeId = clients.find((client) => client.id === activeClientId)?.storeId ?? "";
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [auditEntries, setAuditEntries] = useState<PosAuditEntry[]>([]);
  const [returnEntries, setReturnEntries] = useState<PosReturnEntry[]>([]);
  const [errorEntries, setErrorEntries] = useState<ClientErrorEntry[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!isSupabaseConfigured || !isSupabaseUuid(storeId)) return;
    setLoading(true);
    try {
      if (filter === "returns") {
        const result = await listPosReturns(storeId);
        setUnavailable(Boolean(result.unavailable));
        setReturnEntries(result.entries ?? []);
        setNote(result.error ?? result.skippedReason ?? "");
      } else if (filter === "errors") {
        const result = await listClientErrorReports(storeId);
        setUnavailable(Boolean(result.unavailable));
        setErrorEntries(result.entries ?? []);
        setNote(result.error ?? result.skippedReason ?? "");
      } else {
        const result = await listPosAuditLog(storeId, filter);
        setUnavailable(Boolean(result.unavailable));
        setAuditEntries(result.entries ?? []);
        setNote(result.error ?? result.skippedReason ?? "");
      }
    } catch {
      setNote(t("activity.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [filter, storeId, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const isEmpty =
    !loading &&
    !unavailable &&
    ((filter === "returns" && returnEntries.length === 0) ||
      (filter === "errors" && errorEntries.length === 0) ||
      (filter !== "returns" && filter !== "errors" && auditEntries.length === 0));

  return (
    <section className="staff-manager-shell">
      <article className="staff-manager-card">
        <div className="activity-filter-row" role="tablist" aria-label={t("view.activityTitle")}>
          {FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={filter === item.id}
              className={filter === item.id ? "activity-filter active" : "activity-filter"}
              onClick={() => setFilter(item.id)}
            >
              {t(item.labelKey)}
            </button>
          ))}
          <button type="button" className="secondary" onClick={() => void refresh()} disabled={loading}>
            {t("common.refresh")}
          </button>
        </div>

        {unavailable && <p className="empty-note">{t("activity.unavailable")}</p>}
        {note && !unavailable && <p className="admin-provision-note">{note}</p>}
        {isEmpty && <p className="empty-note">{t("activity.empty")}</p>}

        {filter !== "returns" && filter !== "errors" && (
          <div className="activity-list">
            {auditEntries.map((entry) => (
              <article key={entry.id} className="activity-entry">
                <div>
                  <strong>
                    {ACTION_LABEL_KEYS[entry.action]
                      ? t(ACTION_LABEL_KEYS[entry.action])
                      : entry.action}
                    {entry.entityLabel ? ` — ${entry.entityLabel}` : ""}
                  </strong>
                  <small>
                    {entry.action === "ambiguous_pin_login"
                      ? t("activity.ambiguousPinDetail")
                      : auditDetail(entry)}
                  </small>
                </div>
                <div className="activity-entry-meta">
                  <span>{formatDateTime(entry.createdAt)}</span>
                  <span>{entry.actorUserId ? t("activity.byOwner") : t("activity.bySystem")}</span>
                </div>
              </article>
            ))}
          </div>
        )}

        {filter === "returns" && (
          <div className="activity-list">
            {returnEntries.map((entry) => (
              <article key={entry.id} className="activity-entry">
                <div>
                  <strong>
                    {t("activity.returnReceipt", { receipt: entry.originalReceiptNumber })} ·{" "}
                    {formatMoney(entry.refundTotal)}
                  </strong>
                  <small>
                    {entry.reason}
                    {entry.memberName
                      ? ` · ${t("activity.returnBy", { name: entry.memberName })}`
                      : ""}
                    {` · ${entry.refundMethod} · ${entry.returnedQuantity}`}
                  </small>
                </div>
                <div className="activity-entry-meta">
                  <span>{formatDateTime(entry.createdAt)}</span>
                </div>
              </article>
            ))}
          </div>
        )}

        {filter === "errors" && (
          <div className="activity-list">
            {errorEntries.map((entry) => (
              <article key={entry.id} className="activity-entry">
                <div>
                  <strong>{entry.message}</strong>
                  <small>
                    {entry.source}
                    {entry.pagePath ? ` · ${entry.pagePath}` : ""}
                    {entry.occurrenceCount > 1
                      ? ` · ${t("activity.errorCount", { count: entry.occurrenceCount })}`
                      : ""}
                  </small>
                </div>
                <div className="activity-entry-meta">
                  <span>{formatDateTime(entry.lastSeenAt)}</span>
                </div>
              </article>
            ))}
          </div>
        )}
      </article>
    </section>
  );
}
