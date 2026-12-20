import { useLiveRefresh } from "../hooks/useLiveRefresh";
import { KhaataPanel } from "./KhaataPanel";
import { Archive, History, Pencil, Plus, RefreshCw, Save, UsersRound, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  listStoreCustomerPurchases,
  listStoreCustomers,
  retireStoreCustomer,
  saveStoreCustomer
} from "../services/customerService";
import { isSupabaseUuid } from "../services/catalogService";
import { isSupabaseConfigured } from "../services/supabase";
import { useT } from "../i18n/language";
import type { Translator } from "../i18n/strings";
import { localizeServiceError } from "../utils/serviceErrors";
import { usePOSStore } from "../stores/posStore";
import type { Customer, CustomerPurchase } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

function emptyCustomerForm() {
  return { id: "", name: "", phone: "", email: "", address: "", note: "", isActive: true };
}

function customerForm(customer: Customer) {
  return {
    id: customer.id,
    name: customer.name,
    phone: customer.phone ?? "",
    email: customer.email ?? "",
    address: customer.address ?? "",
    note: customer.note ?? "",
    isActive: customer.isActive
  };
}

function readablePaymentMethod(method: string | undefined, t: Translator) {
  const labels: Record<string, string> = {
    cash: t("settings.cash"),
    mmqr: "MMQR",
    kbzpay: "KBZPay",
    wavepay: "WavePay",
    aya_pay: "AYA Pay",
    cb_pay: "CB Pay",
    bank_transfer: t("settings.bank"),
    credit: t("pay.credit")
  };
  return method?.split(", ").map((value) => labels[value] ?? value).join(", ") || t("settings.noPaymentRecord");
}

export function CustomerManager() {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const activeClient = useMemo(
    () => clients.find((client) => client.id === activeClientId),
    [activeClientId, clients]
  );
  const storeId = activeClient?.storeId ?? "";
  const remoteStore = isSupabaseConfigured && isSupabaseUuid(storeId);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [form, setForm] = useState(emptyCustomerForm);
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);
  const [historyCustomer, setHistoryCustomer] = useState<Customer | null>(null);
  const [purchases, setPurchases] = useState<CustomerPurchase[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const refresh = useCallback(
    async (keepNote = false) => {
      if (!remoteStore) {
        setCustomers([]);
        return;
      }

      setLoading(true);
      try {
        const result = await listStoreCustomers(storeId, { includeInactive: true });
        if (result.customers) {
          setCustomers(result.customers);
          if (!keepNote) {
            setNote("");
          }
        } else {
          setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotLoadCustomers"));
        }
      } finally {
        setLoading(false);
      }
    },
    [remoteStore, storeId]
  );

    // Cross-device: pick up other devices' changes without manual refresh.
  useLiveRefresh(refresh, { intervalMs: 30000, runImmediately: false });

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const saveCustomer = async () => {
    if (!form.name.trim()) {
      setNote(t("settings.customerNameIsRequired"));
      return;
    }
    if (!remoteStore) {
      setNote(t("settings.connectThisShopToSupabaseBefore8"));
      return;
    }

    setLoading(true);
    setNote("");
    try {
      const result = await saveStoreCustomer(storeId, form);
      if (result.error || result.skippedReason) {
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotSaveTheCustomer"));
        return;
      }
      setForm(emptyCustomerForm());
      await refresh(true);
      setNote(t("settings.customerSavedForThisShop"));
    } finally {
      setLoading(false);
    }
  };

  const editCustomer = (customer: Customer) => {
    setForm(customerForm(customer));
    setNote("");
  };

  const retireCustomer = async (customer: Customer) => {
    if (!window.confirm(t("settings.retireConfirmCustomer", { name: customer.name }))) {
      return;
    }

    setLoading(true);
    try {
      const result = await retireStoreCustomer(storeId, customer.id);
      if (result.error || result.skippedReason) {
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotRetireTheCustomer"));
        return;
      }
      if (form.id === customer.id) {
        setForm(emptyCustomerForm());
      }
      if (historyCustomer?.id === customer.id) {
        setHistoryCustomer({ ...historyCustomer, isActive: false });
      }
      await refresh(true);
      setNote(t("settings.retiredCustomer", { name: customer.name }));
    } finally {
      setLoading(false);
    }
  };

  const openHistory = async (customer: Customer) => {
    setHistoryCustomer(customer);
    setPurchases([]);
    if (!remoteStore) {
      return;
    }

    setHistoryLoading(true);
    try {
      const result = await listStoreCustomerPurchases(storeId, customer.id);
      if (result.purchases) {
        setPurchases(result.purchases);
      } else {
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotLoadCustomerReceiptHistory"));
      }
    } finally {
      setHistoryLoading(false);
    }
  };

  return (
    <article className="shop-settings-card customer-manager">
      <header>
        <UsersRound size={20} />
        <div>
          <strong>{t("settings.customers")}</strong>
          <span>{t("settings.saveContactDetailsOnceAndAttach")}</span>
        </div>
        <button className="icon-toggle" type="button" onClick={() => void refresh()} title={t("settings.refreshCustomers")} disabled={loading}>
          <RefreshCw size={17} />
        </button>
      </header>

      {!remoteStore ? (
        <p className="empty-note">{t("settings.connectThisShopToSupabaseBefore7")}</p>
      ) : (
        <>
          <div className="customer-form-grid">
            <label>
              <span>{t("settings.customerName")}</span>
              <input
                value={form.name}
                maxLength={120}
                onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                placeholder={t("settings.customerName")}
              />
            </label>
            <label>
              <span>{t("settings.phone")}</span>
              <input
                value={form.phone}
                maxLength={60}
                inputMode="tel"
                onChange={(event) => setForm((current) => ({ ...current, phone: event.target.value }))}
                placeholder={t("settings.optional")}
              />
            </label>
            <label>
              <span>{t("settings.email")}</span>
              <input
                value={form.email}
                maxLength={255}
                inputMode="email"
                onChange={(event) => setForm((current) => ({ ...current, email: event.target.value }))}
                placeholder={t("settings.optional")}
              />
            </label>
            <label>
              <span>{t("settings.address")}</span>
              <input
                value={form.address}
                maxLength={500}
                onChange={(event) => setForm((current) => ({ ...current, address: event.target.value }))}
                placeholder={t("settings.optional")}
              />
            </label>
            <label className="customer-form-wide">
              <span>{t("settings.internalNote")}</span>
              <input
                value={form.note}
                maxLength={1000}
                onChange={(event) => setForm((current) => ({ ...current, note: event.target.value }))}
                placeholder={t("settings.deliveryPreferenceRelationshipNoteOrReminder")}
              />
            </label>
            {form.id && (
              <label className="customer-active-toggle">
                <input
                  type="checkbox"
                  checked={form.isActive}
                  onChange={(event) => setForm((current) => ({ ...current, isActive: event.target.checked }))}
                />
                {t("settings.activeCustomer")}
              </label>
            )}
          </div>
          <div className="customer-form-actions">
            <button className="admin-primary" type="button" onClick={() => void saveCustomer()} disabled={loading}>
              {form.id ? <Save size={17} /> : <Plus size={17} />}
              {form.id ? t("settings.saveCustomer") : t("settings.addCustomer")}
            </button>
            {form.id && (
              <button className="form-secondary-action" type="button" onClick={() => setForm(emptyCustomerForm())} disabled={loading}>
                <X size={17} />
                {t("settings.cancel")}
              </button>
            )}
          </div>

          <div className="customer-list" aria-label={t("settings.customersForThisShop")}>
            {customers.map((customer) => (
              <article key={customer.id} className={!customer.isActive ? "inactive" : ""}>
                <div>
                  <strong>{customer.name}</strong>
                  <span>{[customer.phone, customer.email].filter(Boolean).join(" · ") || t("settings.noContactDetails")}</span>
                  <small>
                    {customer.transactionCount ?? 0} receipts · Net sales {formatMoney(customer.totalSpent ?? 0)}
                    {customer.lastPurchaseAt ? t("settings.lastSale", { time: formatDateTime(customer.lastPurchaseAt) }) : ""}
                  </small>
                </div>
                <div>
                  <span className={customer.isActive ? "status-chip" : "status-chip muted"}>{customer.isActive ? t("settings.active") : t("settings.retired")}</span>
                  <button type="button" onClick={() => void openHistory(customer)} title={t("settings.viewHistory", { name: customer.name })} disabled={loading}>
                    <History size={16} />
                  </button>
                  <button type="button" onClick={() => editCustomer(customer)} title={t("settings.editNamed", { name: customer.name })} disabled={loading}>
                    <Pencil size={16} />
                  </button>
                  {customer.isActive && (
                    <button type="button" onClick={() => void retireCustomer(customer)} title={t("settings.retireNamed", { name: customer.name })} disabled={loading}>
                      <Archive size={16} />
                    </button>
                  )}
                </div>
              </article>
            ))}
            {!loading && !customers.length && <p className="empty-note">{t("settings.noCustomersSavedForThisShop")}</p>}
          </div>

          {historyCustomer && (
            <section className="customer-history" aria-label={`${historyCustomer.name} receipt history`}>
              <div className="customer-history-heading">
                <div>
                  <strong>{historyCustomer.name} receipt history</strong>
                  <span>{t("settings.salesAndReturnsAreShownTogether")}</span>
                </div>
                <button type="button" title={t("settings.closeReceiptHistory")} onClick={() => setHistoryCustomer(null)}>
                  <X size={17} />
                </button>
              </div>
              {historyLoading ? (
                <p className="empty-note">{t("settings.loadingReceiptHistory")}</p>
              ) : purchases.length ? (
                <div className="customer-history-list">
                  {purchases.map((purchase) => (
                    <article key={purchase.id} className={purchase.transactionType === "return" ? "return" : ""}>
                      <div>
                        <strong>{purchase.transactionNumber}</strong>
                        <span>{[purchase.branchName, readablePaymentMethod(purchase.paymentMethod, t)].filter(Boolean).join(" · ")}</span>
                        <small>{formatDateTime(purchase.createdAt)}</small>
                      </div>
                      <strong>{purchase.transactionType === "return" ? "-" : ""}{formatMoney(Math.abs(purchase.total))}</strong>
                    </article>
                  ))}
                </div>
              ) : (
                <p className="empty-note">{t("settings.noCompletedReceiptsWereFoundFor")}</p>
              )}
            </section>
          )}
        </>
      )}
      {note && <p className="admin-provision-note">{note}</p>}
      <KhaataPanel />
    </article>
  );
}
