import { HandCoins, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useT } from "../i18n/language";
import { isSupabaseUuid } from "../services/catalogService";
import {
  listSupplierPayableBalances,
  listSupplierPayableStatement,
  recordSupplierPayment,
  type PayableLedgerEntry,
  type SupplierPayableBalance
} from "../services/khaataService";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import { formatDateTime, formatMoney, yangonBusinessDate } from "../utils/currency";
import { agingBuckets, validateLedgerPayment } from "../utils/khaata";
import { localizeServiceError } from "../utils/serviceErrors";

const METHODS = ["cash", "kbzpay", "wavepay", "mmqr", "aya_pay", "cb_pay", "bank_transfer"];

/** Owner supplier-payable book (U4a): balances, FIFO aging, partial payments. */
export function PayablePanel() {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const storeId = useMemo(
    () => clients.find((client) => client.id === activeClientId)?.storeId ?? "",
    [activeClientId, clients]
  );
  const remoteStore = isSupabaseConfigured && isSupabaseUuid(storeId);
  const [balances, setBalances] = useState<SupplierPayableBalance[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [entries, setEntries] = useState<PayableLedgerEntry[]>([]);
  const [payAmount, setPayAmount] = useState("");
  const [payMethod, setPayMethod] = useState("cash");
  const [note, setNote] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);

  const selected = balances.find((row) => row.supplierId === selectedId);
  const totalOwed = balances.reduce((sum, row) => sum + row.payableBalance, 0);
  const aging = useMemo(() => agingBuckets(entries, yangonBusinessDate()), [entries]);

  const refresh = useCallback(async () => {
    if (!remoteStore) return;
    const result = await listSupplierPayableBalances(storeId);
    if (result.unavailable) {
      setUnavailable(true);
      return;
    }
    if (result.error) {
      setNote(localizeServiceError(t, result.error) ?? result.error);
      return;
    }
    setUnavailable(false);
    setBalances(result.data ?? []);
  }, [remoteStore, storeId, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!selected) {
      setEntries([]);
      return;
    }
    void listSupplierPayableStatement(storeId, selected.supplierId).then((result) => {
      if (result.data) setEntries(result.data);
    });
  }, [selected?.supplierId, selected?.payableBalance, storeId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!remoteStore) return null;

  const pay = async () => {
    if (!selected) return;
    const amount = Number(payAmount);
    if (!validateLedgerPayment(amount, selected.payableBalance)) {
      setNote(t("pay.repaymentInvalid"));
      return;
    }
    setBusy(true);
    try {
      const result = await recordSupplierPayment({
        storeId,
        supplierId: selected.supplierId,
        amount,
        method: payMethod,
        clientEntryId: crypto.randomUUID()
      });
      if (result.unavailable) setUnavailable(true);
      else if (result.error) setNote(localizeServiceError(t, result.error) ?? result.error);
      else {
        setPayAmount("");
        await refresh();
      }
    } finally {
      setBusy(false);
    }
  };

  const entryLabel = (entry: PayableLedgerEntry) =>
    entry.entryType === "receiving_credit"
      ? t("payable.entryCharge")
      : entry.entryType === "payment"
        ? t("payable.entryPayment")
        : t("payable.entryAdjustment");

  return (
    <article className="shop-settings-card payable-panel">
      <header>
        <HandCoins size={20} />
        <div>
          <strong>{t("payable.title")}</strong>
          <span>{t("payable.hint")}</span>
        </div>
        <button className="icon-toggle" type="button" onClick={() => void refresh()} disabled={busy}>
          <RefreshCw size={17} />
        </button>
      </header>
      {unavailable ? (
        <p className="empty-note">{t("payable.needsMigration")}</p>
      ) : (
        <>
          <p className="admin-provision-note">{t("payable.totalOwed", { amount: formatMoney(totalOwed) })}</p>
          <div className="customer-list">
            {balances.map((row) => (
              <article key={row.supplierId} className={row.supplierId === selectedId ? "selected-row" : ""}>
                <div>
                  <strong>{row.name}</strong>
                  <small>
                    {t("payable.owed", { amount: formatMoney(row.payableBalance) })}
                    {row.oldestDueDate ? ` · ${t("payable.due", { date: row.oldestDueDate })}` : ""}
                  </small>
                </div>
                <button type="button" onClick={() => setSelectedId(row.supplierId)}>
                  {t("payable.statement")}
                </button>
              </article>
            ))}
          </div>
          {selected && (
            <section className="khaata-detail">
              <p className="admin-provision-note">
                {t("payable.aging", {
                  current: formatMoney(aging.current),
                  d31: formatMoney(aging.days31to60),
                  d61: formatMoney(aging.days61to90),
                  d90: formatMoney(aging.over90)
                })}
              </p>
              <div className="customer-form-grid">
                <label>
                  <span>{t("payable.payAmount")}</span>
                  <input inputMode="numeric" value={payAmount} onChange={(e) => setPayAmount(e.target.value)} />
                </label>
                <label>
                  <span>{t("khaata.method")}</span>
                  <select value={payMethod} onChange={(e) => setPayMethod(e.target.value)}>
                    {METHODS.map((method) => (
                      <option key={method} value={method}>
                        {method}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="customer-form-actions">
                <button className="admin-primary" type="button" onClick={() => void pay()} disabled={busy}>
                  {t("payable.pay")}
                </button>
              </div>
              <div className="customer-history-list">
                {entries.length ? (
                  entries.map((entry) => (
                    <article key={entry.id} className={entry.amount < 0 ? "return" : ""}>
                      <div>
                        <strong>{entryLabel(entry)}</strong>
                        <span>
                          {[entry.method, entry.reference, entry.dueDate ? t("payable.due", { date: entry.dueDate }) : ""]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                        <small>{formatDateTime(entry.createdAt)}</small>
                      </div>
                      <strong>
                        {entry.amount > 0 ? "+" : "-"}
                        {formatMoney(Math.abs(entry.amount))} → {formatMoney(entry.balanceAfter)}
                      </strong>
                    </article>
                  ))
                ) : (
                  <p className="empty-note">{t("payable.noEntries")}</p>
                )}
              </div>
            </section>
          )}
        </>
      )}
      {note && <p className="admin-provision-note">{note}</p>}
    </article>
  );
}
