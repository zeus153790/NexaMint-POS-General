import { useLiveRefresh } from "../hooks/useLiveRefresh";
import { PayablePanel } from "./PayablePanel";
import { Archive, Pencil, Plus, RefreshCw, Save, Truck, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isSupabaseUuid } from "../services/catalogService";
import { listStoreSuppliers, retireStoreSupplier, saveStoreSupplier } from "../services/myanmarRetailService";
import { isSupabaseConfigured } from "../services/supabase";
import { useT } from "../i18n/language";
import { localizeServiceError } from "../utils/serviceErrors";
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
  const t = useT();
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
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotLoadSuppliers"));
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
      setNote(t("settings.supplierNameIsRequired"));
      return;
    }
    if (!remoteStore) {
      setNote(t("settings.connectThisShopToSupabaseBefore5"));
      return;
    }

    setLoading(true);
    setNote("");
    try {
      const result = await saveStoreSupplier(storeId, form);
      if (result.error || result.skippedReason) {
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotSaveTheSupplier"));
        return;
      }
      setForm(emptySupplierForm());
      await refresh();
      setNote(t("settings.supplierSavedForThisShop"));
    } finally {
      setLoading(false);
    }
  };

  const editSupplier = (supplier: Supplier) => {
    setForm(supplierForm(supplier));
    setNote("");
  };

  const retireSupplier = async (supplier: Supplier) => {
    if (!window.confirm(t("settings.retireConfirmSupplier", { name: supplier.name }))) {
      return;
    }

    setLoading(true);
    try {
      const result = await retireStoreSupplier(storeId, supplier.id);
      if (result.error || result.skippedReason) {
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotRetireTheSupplier"));
        return;
      }
      if (form.id === supplier.id) {
        setForm(emptySupplierForm());
      }
      await refresh();
      setNote(t("settings.retiredSupplier", { name: supplier.name }));
    } finally {
      setLoading(false);
    }
  };

  return (
    <article className="shop-settings-card supplier-manager">
      <header>
        <Truck size={20} />
        <div>
          <strong>{t("settings.suppliers")}</strong>
          <span>{t("settings.keepReceivingInvoiceReferencesAndWeighted")}</span>
        </div>
        <button className="icon-toggle" type="button" onClick={() => void refresh()} title={t("settings.refreshSuppliers")} disabled={loading}>
          <RefreshCw size={17} />
        </button>
      </header>

      {!remoteStore ? (
        <p className="empty-note">{t("settings.connectThisShopToSupabaseBefore4")}</p>
      ) : (
        <>
          <div className="supplier-form-grid">
            <label>
              <span>{t("settings.supplierName")}</span>
              <input
                value={form.name}
                maxLength={120}
                onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                placeholder={t("settings.supplierOrWholesaler")}
              />
            </label>
            <label>
              <span>{t("settings.contactPerson")}</span>
              <input
                value={form.contactName}
                maxLength={100}
                onChange={(event) => setForm((current) => ({ ...current, contactName: event.target.value }))}
                placeholder={t("settings.optional")}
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
              <span>{t("settings.address")}</span>
              <input
                value={form.address}
                maxLength={300}
                onChange={(event) => setForm((current) => ({ ...current, address: event.target.value }))}
                placeholder={t("settings.optional")}
              />
            </label>
            <label className="supplier-form-wide">
              <span>{t("settings.internalNote")}</span>
              <input
                value={form.note}
                maxLength={500}
                onChange={(event) => setForm((current) => ({ ...current, note: event.target.value }))}
                placeholder={t("settings.deliveryTermsInvoiceContactOrNote")}
              />
            </label>
            {form.id && (
              <label className="supplier-active-toggle">
                <input
                  type="checkbox"
                  checked={form.isActive}
                  onChange={(event) => setForm((current) => ({ ...current, isActive: event.target.checked }))}
                />
                {t("settings.activeSupplier")}
              </label>
            )}
          </div>
          <div className="supplier-form-actions">
            <button className="admin-primary" type="button" onClick={() => void saveSupplier()} disabled={loading}>
              {form.id ? <Save size={17} /> : <Plus size={17} />}
              {form.id ? t("settings.saveSupplier") : t("settings.addSupplier")}
            </button>
            {form.id && (
              <button className="form-secondary-action" type="button" onClick={() => setForm(emptySupplierForm())} disabled={loading}>
                <X size={17} />
                {t("settings.cancel")}
              </button>
            )}
          </div>

          <div className="supplier-list" aria-label={t("settings.suppliersForThisShop")}>
            {suppliers.map((supplier) => (
              <article key={supplier.id} className={!supplier.isActive ? "inactive" : ""}>
                <div>
                  <strong>{supplier.name}</strong>
                  <span>{[supplier.contactName, supplier.phone].filter(Boolean).join(" · ") || t("settings.noContactDetails")}</span>
                  {(supplier.address || supplier.note) && <small>{[supplier.address, supplier.note].filter(Boolean).join(" · ")}</small>}
                </div>
                <div>
                  <span className={supplier.isActive ? "status-chip" : "status-chip muted"}>{supplier.isActive ? t("settings.active") : t("settings.retired")}</span>
                  <button type="button" onClick={() => editSupplier(supplier)} title={t("settings.editNamed", { name: supplier.name })} disabled={loading}>
                    <Pencil size={16} />
                  </button>
                  {supplier.isActive && (
                    <button type="button" onClick={() => void retireSupplier(supplier)} title={t("settings.retireNamed", { name: supplier.name })} disabled={loading}>
                      <Archive size={16} />
                    </button>
                  )}
                </div>
              </article>
            ))}
            {!loading && !suppliers.length && <p className="empty-note">{t("settings.noSuppliersSavedForThisShop")}</p>}
          </div>
        </>
      )}
      {note && <p className="admin-provision-note">{note}</p>}
      <PayablePanel />
    </article>
  );
}
