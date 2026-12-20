import { BookOpenCheck, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useT } from "../i18n/language";
import { isSupabaseUuid } from "../services/catalogService";
import {
  listCustomerCreditStatement,
  listKhaataBalances,
  recordCustomerRepayment,
  setCustomerCredit,
  type CreditLedgerEntry,
  type KhaataBalance
} from "../services/khaataService";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import { formatDateTime, formatMoney } from "../utils/currency";
import { validateLedgerPayment } from "../utils/khaata";
import { localizeServiceError } from "../utils/serviceErrors";
import { setCustomerPriceTier, setCustomerProductPrice } from "../services/tradeService";

const METHODS = ["cash", "kbzpay", "wavepay", "mmqr", "aya_pay", "cb_pay", "bank_transfer"];

/** Owner khaata book (U4a): balances, limits, partial repayments, statement. */
export function KhaataPanel() {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const storeId = useMemo(
    () => clients.find((client) => client.id === activeClientId)?.storeId ?? "",
    [activeClientId, clients]
  );
  const remoteStore = isSupabaseConfigured && isSupabaseUuid(storeId);
  const [balances, setBalances] = useState<KhaataBalance[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [entries, setEntries] = useState<CreditLedgerEntry[]>([]);
  const [limitInput, setLimitInput] = useState("");
  const [enabledInput, setEnabledInput] = useState(false);
  const [repayAmount, setRepayAmount] = useState("");
  const [repayMethod, setRepayMethod] = useState("cash");
  const [note, setNote] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tierInput, setTierInput] = useState<"retail" | "wholesale">("retail");
  const [overrideProductId, setOverrideProductId] = useState("");
  const [overridePrice, setOverridePrice] = useState("");
  const products = usePOSStore((state) => state.products);

  const selected = balances.find((row) => row.customerId === selectedId);
  const totalOwed = balances.reduce((sum, row) => sum + row.creditBalance, 0);

  const refresh = useCallback(async () => {
    if (!remoteStore) return;
    const result = await listKhaataBalances(storeId);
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
    setLimitInput(String(selected.creditLimit || ""));
    setTierInput(selected.priceTier ?? "retail");
    setEnabledInput(selected.creditEnabled);
    void listCustomerCreditStatement(storeId, selected.customerId).then((result) => {
      if (result.data) setEntries(result.data);
    });
  }, [selected?.customerId, selected?.creditBalance, storeId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!remoteStore) return null;

  const saveSettings = async () => {
    if (!selected) return;
    const limit = Number(limitInput || 0);
    if (!Number.isFinite(limit) || limit < 0) return;
    setBusy(true);
    try {
      const result = await setCustomerCredit(storeId, selected.customerId, enabledInput, limit);
      if (result.unavailable) setUnavailable(true);
      else if (result.error) setNote(localizeServiceError(t, result.error) ?? result.error);
      else {
        setNote(t("khaata.saved"));
        await refresh();
      }
    } finally {
      setBusy(false);
    }
  };

  const repay = async () => {
    if (!selected) return;
    const amount = Number(repayAmount);
    if (!validateLedgerPayment(amount, selected.creditBalance)) {
      setNote(t("pay.repaymentInvalid"));
      return;
    }
    setBusy(true);
    try {
      const result = await recordCustomerRepayment({
        storeId,
        customerId: selected.customerId,
        amount,
        method: repayMethod,
        clientEntryId: crypto.randomUUID()
      });
      if (result.unavailable) setUnavailable(true);
      else if (result.error) setNote(localizeServiceError(t, result.error) ?? result.error);
      else {
        setRepayAmount("");
        setNote(t("pay.repaymentDone", { balance: formatMoney(result.data ?? 0) }));
        await refresh();
      }
    } finally {
      setBusy(false);
    }
  };

  const entryLabel = (entry: CreditLedgerEntry) =>
    entry.entryType === "credit_sale"
      ? t("khaata.entryCreditSale")
      : entry.entryType === "repayment"
        ? t("khaata.entryRepayment")
        : entry.entryType === "return_credit"
          ? t("khaata.entryReturnCredit")
          : t("khaata.entryAdjustment");

  return (
    <article className="shop-settings-card khaata-panel">
      <header>
        <BookOpenCheck size={20} />
        <div>
          <strong>{t("khaata.title")}</strong>
          <span>{t("khaata.hint")}</span>
        </div>
        <button className="icon-toggle" type="button" onClick={() => void refresh()} disabled={busy}>
          <RefreshCw size={17} />
        </button>
      </header>
      {unavailable ? (
        <p className="empty-note">{t("khaata.needsMigration")}</p>
      ) : (
        <>
          <p className="admin-provision-note">{t("khaata.totalOwed", { amount: formatMoney(totalOwed) })}</p>
          <div className="customer-list">
            {balances.map((row) => (
              <article key={row.customerId} className={row.customerId === selectedId ? "selected-row" : ""}>
                <div>
                  <strong>{row.name}</strong>
                  <span>{row.phone ?? ""}</span>
                  <small>
                    {t("khaata.balance", { amount: formatMoney(row.creditBalance) })}
                    {row.creditEnabled ? ` · ${t("khaata.limit")}: ${formatMoney(row.creditLimit)}` : ""}
                  </small>
                </div>
                <button type="button" onClick={() => setSelectedId(row.customerId)}>
                  {t("khaata.statement")}
                </button>
              </article>
            ))}
          </div>
          {selected && (
            <section className="khaata-detail">
              <div className="customer-form-grid">
                <label>
                  <span>{t("khaata.limit")}</span>
                  <input inputMode="numeric" value={limitInput} onChange={(e) => setLimitInput(e.target.value)} />
                </label>
                <label className="customer-active-toggle">
                  <input type="checkbox" checked={enabledInput} onChange={(e) => setEnabledInput(e.target.checked)} />
                  {t("khaata.enable")}
                </label>
                <label>
                  <span>{t("khaata.repayAmount")}</span>
                  <input inputMode="numeric" value={repayAmount} onChange={(e) => setRepayAmount(e.target.value)} />
                </label>
                <label>
                  <span>{t("khaata.method")}</span>
                  <select value={repayMethod} onChange={(e) => setRepayMethod(e.target.value)}>
                    {METHODS.map((method) => (
                      <option key={method} value={method}>
                        {method}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="customer-form-grid">
                <label>
                  <span>{t("trade.customerTier")}</span>
                  <select
                    value={tierInput}
                    onChange={(e) => {
                      const tier = e.target.value as "retail" | "wholesale";
                      setTierInput(tier);
                      void setCustomerPriceTier(storeId, selected.customerId, tier).then((result) => {
                        if (result.unavailable) setUnavailable(true);
                        else if (result.error) setNote(localizeServiceError(t, result.error) ?? result.error);
                        else {
                          setNote(t("trade.tierSaved"));
                          void refresh();
                        }
                      });
                    }}
                  >
                    <option value="retail">{t("trade.retail")}</option>
                    <option value="wholesale">{t("trade.wholesale")}</option>
                  </select>
                </label>
                <label>
                  <span>{t("trade.overridePrice")}</span>
                  <select value={overrideProductId} onChange={(e) => setOverrideProductId(e.target.value)}>
                    <option value="">—</option>
                    {products.map((product) => (
                      <option key={product.id} value={product.id}>{product.name}</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>{t("billing.invoiceAmount")}</span>
                  <input inputMode="numeric" value={overridePrice} onChange={(e) => setOverridePrice(e.target.value)} />
                </label>
              </div>
              <div className="customer-form-actions">
                <button
                  className="form-secondary-action"
                  type="button"
                  disabled={busy || !overrideProductId || !overridePrice.trim()}
                  onClick={() =>
                    void setCustomerProductPrice(storeId, selected.customerId, overrideProductId, Number(overridePrice)).then(
                      (result) => {
                        if (result.unavailable) setUnavailable(true);
                        else if (result.error) setNote(localizeServiceError(t, result.error) ?? result.error);
                        else setNote(t("trade.overrideSaved"));
                      }
                    )
                  }
                >
                  {t("trade.overridePrice")}
                </button>
              </div>
              <div className="customer-form-actions">
                <button className="admin-primary" type="button" onClick={() => void saveSettings()} disabled={busy}>
                  {t("khaata.save")}
                </button>
                <button className="form-secondary-action" type="button" onClick={() => void repay()} disabled={busy}>
                  {t("khaata.repay")}
                </button>
              </div>
              <div className="customer-history-list">
                {entries.length ? (
                  entries.map((entry) => (
                    <article key={entry.id} className={entry.amount < 0 ? "return" : ""}>
                      <div>
                        <strong>
                          {entryLabel(entry)}
                          {entry.transactionNumber ? ` · ${entry.transactionNumber}` : ""}
                        </strong>
                        <span>{[entry.method, entry.reference, entry.note].filter(Boolean).join(" · ")}</span>
                        <small>{formatDateTime(entry.createdAt)}</small>
                      </div>
                      <strong>
                        {entry.amount > 0 ? "+" : "-"}
                        {formatMoney(Math.abs(entry.amount))} → {formatMoney(entry.balanceAfter)}
                      </strong>
                    </article>
                  ))
                ) : (
                  <p className="empty-note">{t("khaata.noEntries")}</p>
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
