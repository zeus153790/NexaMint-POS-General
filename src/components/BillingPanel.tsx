import { ReceiptText } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useT } from "../i18n/language";
import { isSupabaseUuid } from "../services/catalogService";
import {
  createPlatformInvoice,
  listPlatformInvoices,
  recordPlatformInvoicePayment,
  updatePlatformSubscription,
  voidPlatformInvoice,
  type PlatformInvoice
} from "../services/tradeService";
import type { ClientAccount } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";
import { localizeServiceError } from "../utils/serviceErrors";

const PLANS = ["starter", "growth", "pro", "enterprise"] as const;
const STATUSES = ["trial", "active", "grace", "past_due", "suspended", "cancelled"] as const;

/**
 * Super-admin billing basics (U4b): plan/subscription status, trial/grace,
 * invoice records. No payment gateway — payments received outside the
 * system (KBZPay transfer, cash) are recorded against invoices.
 */
export function BillingPanel({ client, onChanged }: { client: ClientAccount; onChanged?: () => void }) {
  const t = useT();
  const [plan, setPlan] = useState<ClientAccount["plan"]>(client.plan);
  const [status, setStatus] = useState<string>(client.subscriptionStatus ?? "trial");
  const [periodEnd, setPeriodEnd] = useState((client.currentPeriodEnd ?? client.trialEndsAt ?? "").slice(0, 10));
  const [graceDays, setGraceDays] = useState(String(client.graceDays ?? 7));
  const [invoices, setInvoices] = useState<PlatformInvoice[]>([]);
  const [invoiceAmount, setInvoiceAmount] = useState(String(client.monthlyPrice || ""));
  const [invoiceDue, setInvoiceDue] = useState("");
  const [extendTo, setExtendTo] = useState("");
  const [note, setNote] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setPlan(client.plan);
    setStatus(client.subscriptionStatus ?? "trial");
    setPeriodEnd((client.currentPeriodEnd ?? client.trialEndsAt ?? "").slice(0, 10));
    setGraceDays(String(client.graceDays ?? 7));
    setInvoiceAmount(String(client.monthlyPrice || ""));
  }, [client.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = useCallback(async () => {
    if (!isSupabaseUuid(client.id)) return;
    const result = await listPlatformInvoices(client.id);
    if (result.unavailable) setUnavailable(true);
    else if (result.data) {
      setUnavailable(false);
      setInvoices(result.data);
    } else if (result.error) setNote(localizeServiceError(t, result.error) ?? result.error);
  }, [client.id, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!isSupabaseUuid(client.id)) return null;

  const statusLabel = (value: string) =>
    value === "trial"
      ? t("billing.statusTrial")
      : value === "active"
        ? t("billing.statusActive")
        : value === "grace"
          ? t("billing.statusGrace")
          : value === "past_due"
            ? t("billing.statusPastDue")
            : value === "suspended"
              ? t("billing.statusSuspended")
              : t("billing.statusCancelled");

  const invoiceLabel = (value: PlatformInvoice["status"]) =>
    value === "paid"
      ? t("billing.invoicePaid")
      : value === "void"
        ? t("billing.invoiceVoid")
        : value === "draft"
          ? t("billing.invoiceDraft")
          : t("billing.invoiceIssued");

  const run = async (action: () => Promise<{ error?: string; unavailable?: boolean }>, done?: string) => {
    setBusy(true);
    try {
      const result = await action();
      if (result.unavailable) setUnavailable(true);
      else if (result.error) setNote(localizeServiceError(t, result.error) ?? result.error);
      else {
        if (done) setNote(done);
        await refresh();
        onChanged?.();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="billing-panel">
      <header>
        <ReceiptText size={18} />
        <div>
          <strong>{t("billing.title")}</strong>
          <span>{t("billing.hint")}</span>
        </div>
      </header>
      {unavailable ? (
        <p className="empty-note">{t("billing.needsMigration")}</p>
      ) : (
        <>
          <div className="customer-form-grid">
            <label>
              <span>{t("billing.plan")}</span>
              <select value={plan} onChange={(e) => setPlan(e.target.value as ClientAccount["plan"])}>
                {PLANS.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{t("billing.status")}</span>
              <select value={status} onChange={(e) => setStatus(e.target.value)}>
                {STATUSES.map((value) => (
                  <option key={value} value={value}>
                    {statusLabel(value)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{t("billing.periodEnd")}</span>
              <input type="date" value={periodEnd} onChange={(e) => setPeriodEnd(e.target.value)} />
            </label>
            <label>
              <span>{t("billing.graceDays")}</span>
              <input inputMode="numeric" value={graceDays} onChange={(e) => setGraceDays(e.target.value)} />
            </label>
          </div>
          <div className="customer-form-actions">
            <button
              className="admin-primary"
              type="button"
              disabled={busy}
              onClick={() =>
                void run(
                  () =>
                    updatePlatformSubscription({
                      clientId: client.id,
                      plan,
                      status,
                      currentPeriodEnd: periodEnd ? `${periodEnd}T23:59:59+06:30` : undefined,
                      graceDays: Math.max(0, Number(graceDays) || 0)
                    }),
                  t("billing.saved")
                )
              }
            >
              {t("billing.save")}
            </button>
          </div>
          <strong>{t("billing.invoices")}</strong>
          <div className="customer-form-grid">
            <label>
              <span>{t("billing.invoiceAmount")}</span>
              <input inputMode="numeric" value={invoiceAmount} onChange={(e) => setInvoiceAmount(e.target.value)} />
            </label>
            <label>
              <span>{t("billing.dueDate")}</span>
              <input type="date" value={invoiceDue} onChange={(e) => setInvoiceDue(e.target.value)} />
            </label>
            <label>
              <span>{t("billing.extendTo")}</span>
              <input type="date" value={extendTo} onChange={(e) => setExtendTo(e.target.value)} />
            </label>
          </div>
          <div className="customer-form-actions">
            <button
              className="form-secondary-action"
              type="button"
              disabled={busy || !(Number(invoiceAmount) > 0)}
              onClick={() =>
                void run(() =>
                  createPlatformInvoice({
                    clientId: client.id,
                    amount: Number(invoiceAmount),
                    dueDate: invoiceDue || undefined,
                    clientInvoiceId: crypto.randomUUID()
                  })
                )
              }
            >
              {t("billing.createInvoice")}
            </button>
          </div>
          <div className="customer-history-list">
            {invoices.length ? (
              invoices.map((invoice) => (
                <article key={invoice.id} className={invoice.status === "void" ? "return" : ""}>
                  <div>
                    <strong>
                      {formatMoney(invoice.amount)} · {invoiceLabel(invoice.status)}
                    </strong>
                    <span>
                      {[invoice.dueDate ? t("billing.dueDate") + " " + invoice.dueDate : "", invoice.reference]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                    <small>{formatDateTime(invoice.createdAt)}</small>
                  </div>
                  {invoice.status === "issued" && (
                    <div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void run(() =>
                            recordPlatformInvoicePayment({
                              invoiceId: invoice.id,
                              method: "kbzpay",
                              extendPeriodEnd: extendTo ? `${extendTo}T23:59:59+06:30` : undefined
                            })
                          )
                        }
                      >
                        {t("billing.markPaid")}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void run(() => voidPlatformInvoice(invoice.id))}
                      >
                        {t("billing.void")}
                      </button>
                    </div>
                  )}
                </article>
              ))
            ) : (
              <p className="empty-note">{t("billing.noInvoices")}</p>
            )}
          </div>
        </>
      )}
      {note && <p className="admin-provision-note">{note}</p>}
    </section>
  );
}
