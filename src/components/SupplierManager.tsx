import { useLiveRefresh } from "../hooks/useLiveRefresh";
import { Archive, Pencil, Plus, RefreshCw, Save, Truck, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isSupabaseUuid } from "../services/catalogService";
import { listStoreSuppliers, retireStoreSupplier, saveStoreSupplier } from "../services/myanmarRetailService";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import type { Supplier } from "../types/pos";

function emptySupplierForm() {
  return { id: "", name: "", contactName: "", phone: "", address: "", note: "", isActive: true };
}

function supplierForm(supplier: Supplier) {
  return {
    id: supplier.id,
    name: supplier.name,
    contactName: supplier.contactName ?? "",
    phone: supplier.phone ?? "",
    address: supplier.address ?? "",
    note: supplier.note ?? "",
    isActive: supplier.isActive
  };
}

export function SupplierManager() {
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const activeClient = useMemo(
    () => clients.find((client) => client.id === activeClientId),
    [activeClientId, clients]
  );
  const storeId = activeClient?.storeId ?? "";
  const remoteStore = isSupabaseConfigured && isSupabaseUuid(storeId);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [form, setForm] = useState(emptySupplierForm);
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!remoteStore) {
      setSuppliers([]);
      return;
    }

    setLoading(true);
    try {
      const result = await listStoreSuppliers(storeId);
      if (result.suppliers) {
        setSuppliers(result.suppliers);
        setNote("");
      } else {
        setNote(result.error ?? result.skippedReason ?? "Could not load suppliers.");
      }
    } finally {
      setLoading(false);
    }
  }, [remoteStore, storeId]);

    // Cross-device: pick up other devices' changes without manual refresh.
  useLiveRefresh(refresh, { intervalMs: 30000, runImmediately: false });

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const saveSupplier = async () => {
    if (!form.name.trim()) {
      setNote("Supplier name is required.");
      return;
    }
    if (!remoteStore) {
      setNote("Connect this shop to Supabase before saving supplier records.");
      return;
    }

    setLoading(true);
    setNote("");
    try {
      const result = await saveStoreSupplier(storeId, form);
      if (result.error || result.skippedReason) {
        setNote(result.error ?? result.skippedReason ?? "Could not save the supplier.");
        return;
      }
      setForm(emptySupplierForm());
      await refresh();
      setNote("Supplier saved for this shop.");
    } finally {
      setLoading(false);
    }
  };

  const editSupplier = (supplier: Supplier) => {
    setForm(supplierForm(supplier));
    setNote("");
  };

  const retireSupplier = async (supplier: Supplier) => {
    if (!window.confirm(`Retire ${supplier.name}? Existing stock receipts will stay in the audit history.`)) {
      return;
    }

    setLoading(true);
    try {
      const result = await retireStoreSupplier(storeId, supplier.id);
      if (result.error || result.skippedReason) {
        setNote(result.error ?? result.skippedReason ?? "Could not retire the supplier.");
        return;
      }
      if (form.id === supplier.id) {
        setForm(emptySupplierForm());
      }
      await refresh();
      setNote(`${supplier.name} was retired. Its past receipts remain intact.`);
    } finally {
      setLoading(false);
    }
  };

  return (
    <article className="shop-settings-card supplier-manager">
      <header>
        <Truck size={20} />
        <div>
          <strong>Suppliers</strong>
          <span>Keep receiving, invoice references, and weighted cost tied to the right supplier.</span>
        </div>
        <button className="icon-toggle" type="button" onClick={() => void refresh()} title="Refresh suppliers" disabled={loading}>
          <RefreshCw size={17} />
        </button>
      </header>

      {!remoteStore ? (
        <p className="empty-note">Connect this shop to Supabase before saving supplier records for live inventory receiving.</p>
      ) : (
        <>
          <div className="supplier-form-grid">
            <label>
              <span>Supplier name</span>
              <input
                value={form.name}
                maxLength={120}
                onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                placeholder="Supplier or wholesaler"
              />
            </label>
            <label>
              <span>Contact person</span>
              <input
                value={form.contactName}
                maxLength={100}
                onChange={(event) => setForm((current) => ({ ...current, contactName: event.target.value }))}
                placeholder="Optional"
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
              <span>Address</span>
              <input
                value={form.address}
                maxLength={300}
                onChange={(event) => setForm((current) => ({ ...current, address: event.target.value }))}
                placeholder="Optional"
              />
            </label>
            <label className="supplier-form-wide">
              <span>Internal note</span>
              <input
                value={form.note}
                maxLength={500}
                onChange={(event) => setForm((current) => ({ ...current, note: event.target.value }))}
                placeholder="Delivery terms, invoice contact, or note"
              />
            </label>
            {form.id && (
              <label className="supplier-active-toggle">
                <input
                  type="checkbox"
                  checked={form.isActive}
                  onChange={(event) => setForm((current) => ({ ...current, isActive: event.target.checked }))}
                />
                Active supplier
              </label>
            )}
          </div>
          <div className="supplier-form-actions">
            <button className="admin-primary" type="button" onClick={() => void saveSupplier()} disabled={loading}>
              {form.id ? <Save size={17} /> : <Plus size={17} />}
              {form.id ? "Save supplier" : "Add supplier"}
            </button>
            {form.id && (
              <button className="form-secondary-action" type="button" onClick={() => setForm(emptySupplierForm())} disabled={loading}>
                <X size={17} />
                Cancel
              </button>
            )}
          </div>

          <div className="supplier-list" aria-label="Suppliers for this shop">
            {suppliers.map((supplier) => (
              <article key={supplier.id} className={!supplier.isActive ? "inactive" : ""}>
                <div>
                  <strong>{supplier.name}</strong>
                  <span>{[supplier.contactName, supplier.phone].filter(Boolean).join(" · ") || "No contact details"}</span>
                  {(supplier.address || supplier.note) && <small>{[supplier.address, supplier.note].filter(Boolean).join(" · ")}</small>}
                </div>
                <div>
                  <span className={supplier.isActive ? "status-chip" : "status-chip muted"}>{supplier.isActive ? "Active" : "Retired"}</span>
                  <button type="button" onClick={() => editSupplier(supplier)} title={`Edit ${supplier.name}`} disabled={loading}>
                    <Pencil size={16} />
                  </button>
                  {supplier.isActive && (
                    <button type="button" onClick={() => void retireSupplier(supplier)} title={`Retire ${supplier.name}`} disabled={loading}>
                      <Archive size={16} />
                    </button>
                  )}
                </div>
              </article>
            ))}
            {!loading && !suppliers.length && <p className="empty-note">No suppliers saved for this shop yet.</p>}
          </div>
        </>
      )}
      {note && <p className="admin-provision-note">{note}</p>}
    </article>
  );
}
