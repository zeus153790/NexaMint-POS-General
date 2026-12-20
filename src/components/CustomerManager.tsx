import { useLiveRefresh } from "../hooks/useLiveRefresh";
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

function readablePaymentMethod(method?: string) {
  const labels: Record<string, string> = {
    cash: "Cash",
    mmqr: "MMQR",
    kbzpay: "KBZPay",
    wavepay: "WavePay",
    aya_pay: "AYA Pay",
    cb_pay: "CB Pay",
    bank_transfer: "Bank"
  };
  return method?.split(", ").map((value) => labels[value] ?? value).join(", ") || "No payment record";
}

export function CustomerManager() {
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
          setNote(result.error ?? result.skippedReason ?? "Could not load customers.");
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
      setNote("Customer name is required.");
      return;
    }
    if (!remoteStore) {
      setNote("Connect this shop to Supabase before saving customer records.");
      return;
    }

    setLoading(true);
    setNote("");
    try {
      const result = await saveStoreCustomer(storeId, form);
      if (result.error || result.skippedReason) {
        setNote(result.error ?? result.skippedReason ?? "Could not save the customer.");
        return;
      }
      setForm(emptyCustomerForm());
      await refresh(true);
      setNote("Customer saved for this shop.");
    } finally {
      setLoading(false);
    }
  };

  const editCustomer = (customer: Customer) => {
    setForm(customerForm(customer));
    setNote("");
  };

  const retireCustomer = async (customer: Customer) => {
    if (!window.confirm(`Retire ${customer.name}? Existing receipts will remain in the audit history.`)) {
      return;
    }

    setLoading(true);
    try {
      const result = await retireStoreCustomer(storeId, customer.id);
      if (result.error || result.skippedReason) {
        setNote(result.error ?? result.skippedReason ?? "Could not retire the customer.");
        return;
      }
      if (form.id === customer.id) {
        setForm(emptyCustomerForm());
      }
      if (historyCustomer?.id === customer.id) {
        setHistoryCustomer({ ...historyCustomer, isActive: false });
      }
      await refresh(true);
      setNote(`${customer.name} was retired. Past receipts remain intact.`);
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
        setNote(result.error ?? result.skippedReason ?? "Could not load customer receipt history.");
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
          <strong>Customers</strong>
          <span>Save contact details once and attach the right customer to a receipt without exposing private notes at the till.</span>
        </div>
        <button className="icon-toggle" type="button" onClick={() => void refresh()} title="Refresh customers" disabled={loading}>
          <RefreshCw size={17} />
        </button>
      </header>

      {!remoteStore ? (
        <p className="empty-note">Connect this shop to Supabase before saving customer records for live receipts.</p>
      ) : (
        <>
          <div className="customer-form-grid">
            <label>
              <span>Customer name</span>
              <input
                value={form.name}
                maxLength={120}
                onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                placeholder="Customer name"
              />
            </label>
            <label>
              <span>Phone</span>
              <input
                value={form.phone}
                maxLength={60}
                inputMode="tel"
                onChange={(event) => setForm((current) => ({ ...current, phone: event.target.value }))}
                placeholder="Optional"
              />
            </label>
            <label>
              <span>Email</span>
              <input
                value={form.email}
                maxLength={255}
                inputMode="email"
                onChange={(event) => setForm((current) => ({ ...current, email: event.target.value }))}
                placeholder="Optional"
              />
            </label>
            <label>
              <span>Address</span>
              <input
                value={form.address}
                maxLength={500}
                onChange={(event) => setForm((current) => ({ ...current, address: event.target.value }))}
                placeholder="Optional"
              />
            </label>
            <label className="customer-form-wide">
              <span>Internal note</span>
              <input
                value={form.note}
                maxLength={1000}
                onChange={(event) => setForm((current) => ({ ...current, note: event.target.value }))}
                placeholder="Delivery preference, relationship note, or reminder"
              />
            </label>
            {form.id && (
              <label className="customer-active-toggle">
                <input
                  type="checkbox"
                  checked={form.isActive}
                  onChange={(event) => setForm((current) => ({ ...current, isActive: event.target.checked }))}
                />
                Active customer
              </label>
            )}
          </div>
          <div className="customer-form-actions">
            <button className="admin-primary" type="button" onClick={() => void saveCustomer()} disabled={loading}>
              {form.id ? <Save size={17} /> : <Plus size={17} />}
              {form.id ? "Save customer" : "Add customer"}
            </button>
            {form.id && (
              <button className="form-secondary-action" type="button" onClick={() => setForm(emptyCustomerForm())} disabled={loading}>
                <X size={17} />
                Cancel
              </button>
            )}
          </div>

          <div className="customer-list" aria-label="Customers for this shop">
            {customers.map((customer) => (
              <article key={customer.id} className={!customer.isActive ? "inactive" : ""}>
                <div>
                  <strong>{customer.name}</strong>
                  <span>{[customer.phone, customer.email].filter(Boolean).join(" · ") || "No contact details"}</span>
                  <small>
                    {customer.transactionCount ?? 0} receipts · Net sales {formatMoney(customer.totalSpent ?? 0)}
                    {customer.lastPurchaseAt ? ` · Last sale ${formatDateTime(customer.lastPurchaseAt)}` : ""}
                  </small>
                </div>
                <div>
                  <span className={customer.isActive ? "status-chip" : "status-chip muted"}>{customer.isActive ? "Active" : "Retired"}</span>
                  <button type="button" onClick={() => void openHistory(customer)} title={`View ${customer.name} receipt history`} disabled={loading}>
                    <History size={16} />
                  </button>
                  <button type="button" onClick={() => editCustomer(customer)} title={`Edit ${customer.name}`} disabled={loading}>
                    <Pencil size={16} />
                  </button>
                  {customer.isActive && (
                    <button type="button" onClick={() => void retireCustomer(customer)} title={`Retire ${customer.name}`} disabled={loading}>
                      <Archive size={16} />
                    </button>
                  )}
                </div>
              </article>
            ))}
            {!loading && !customers.length && <p className="empty-note">No customers saved for this shop yet.</p>}
          </div>

          {historyCustomer && (
            <section className="customer-history" aria-label={`${historyCustomer.name} receipt history`}>
              <div className="customer-history-heading">
                <div>
                  <strong>{historyCustomer.name} receipt history</strong>
                  <span>Sales and returns are shown together so net spend stays honest.</span>
                </div>
                <button type="button" title="Close receipt history" onClick={() => setHistoryCustomer(null)}>
                  <X size={17} />
                </button>
              </div>
              {historyLoading ? (
                <p className="empty-note">Loading receipt history...</p>
              ) : purchases.length ? (
                <div className="customer-history-list">
                  {purchases.map((purchase) => (
                    <article key={purchase.id} className={purchase.transactionType === "return" ? "return" : ""}>
                      <div>
                        <strong>{purchase.transactionNumber}</strong>
                        <span>{[purchase.branchName, readablePaymentMethod(purchase.paymentMethod)].filter(Boolean).join(" · ")}</span>
                        <small>{formatDateTime(purchase.createdAt)}</small>
                      </div>
                      <strong>{purchase.transactionType === "return" ? "-" : ""}{formatMoney(Math.abs(purchase.total))}</strong>
                    </article>
                  ))}
                </div>
              ) : (
                <p className="empty-note">No completed receipts were found for this customer.</p>
              )}
            </section>
          )}
        </>
      )}
      {note && <p className="admin-provision-note">{note}</p>}
    </article>
  );
}
