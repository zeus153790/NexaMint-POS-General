import { Layers3, Plus } from "lucide-react";
import { useState } from "react";
import { useT } from "../i18n/language";
import { isSupabaseUuid } from "../services/catalogService";
import { saveProductVariant } from "../services/tradeService";
import { usePOSStore } from "../stores/posStore";
import type { Product, ProductVariant } from "../types/pos";
import { formatMoney } from "../utils/currency";
import { localizeServiceError } from "../utils/serviceErrors";

interface VariantForm {
  id: string;
  label: string;
  sku: string;
  barcode: string;
  price: string;
  wholesalePrice: string;
  stock: string;
  isActive: boolean;
}

function emptyForm(): VariantForm {
  return { id: "", label: "", sku: "", barcode: "", price: "", wholesalePrice: "", stock: "", isActive: true };
}

function toForm(variant: ProductVariant): VariantForm {
  return {
    id: variant.id,
    label: variant.label,
    sku: variant.sku,
    barcode: variant.barcode ?? "",
    price: variant.price !== undefined ? String(variant.price) : "",
    wholesalePrice: variant.wholesalePrice !== undefined ? String(variant.wholesalePrice) : "",
    stock: String(variant.stock),
    isActive: variant.isActive !== false
  };
}

/** Owner variant CRUD for the product being edited (U4b). */
export function VariantEditor({ product }: { product: Product }) {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const storeId = clients.find((client) => client.id === activeClientId)?.storeId ?? "";
  const [form, setForm] = useState<VariantForm>(emptyForm);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const variants = product.variants ?? [];

  if (!isSupabaseUuid(storeId) || !isSupabaseUuid(product.id)) return null;

  const save = async () => {
    if (!form.label.trim() || !form.sku.trim()) return;
    setBusy(true);
    try {
      const result = await saveProductVariant(storeId, {
        id: form.id || undefined,
        productId: product.id,
        branchId: activeBranchId,
        label: form.label,
        sku: form.sku,
        barcode: form.barcode || undefined,
        price: form.price.trim() ? Number(form.price) : undefined,
        wholesalePrice: form.wholesalePrice.trim() ? Number(form.wholesalePrice) : undefined,
        stock: form.stock.trim() ? Number(form.stock) : undefined,
        isActive: form.isActive
      });
      if (result.unavailable) setNote(t("trade.variantNeedsMigration"));
      else if (result.error) setNote(localizeServiceError(t, result.error) ?? result.error);
      else {
        setNote(t("trade.variantSaved"));
        setForm(emptyForm());
        window.dispatchEvent(new Event("nexamint:remote-data-synced"));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="variant-editor">
      <header>
        <Layers3 size={18} />
        <strong>
          {t("trade.variants")} — {product.name}
        </strong>
      </header>
      <div className="customer-list">
        {variants.map((variant) => (
          <article key={variant.id} className={variant.isActive === false ? "inactive" : ""}>
            <div>
              <strong>{variant.label}</strong>
              <span>{[variant.sku, variant.barcode].filter(Boolean).join(" · ")}</span>
              <small>
                {formatMoney(variant.price ?? product.price + variant.priceDelta)} · {variant.stock}
              </small>
            </div>
            <button type="button" onClick={() => setForm(toForm(variant))}>
              {t("trade.saveVariant")}
            </button>
          </article>
        ))}
      </div>
      <div className="customer-form-grid">
        <label>
          <span>{t("trade.variantLabel")}</span>
          <input value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} />
        </label>
        <label>
          <span>{t("trade.variantSku")}</span>
          <input value={form.sku} onChange={(e) => setForm({ ...form, sku: e.target.value })} />
        </label>
        <label>
          <span>{t("trade.variantBarcode")}</span>
          <input value={form.barcode} onChange={(e) => setForm({ ...form, barcode: e.target.value })} />
        </label>
        <label>
          <span>{t("trade.variantPrice")}</span>
          <input inputMode="numeric" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} />
        </label>
        <label>
          <span>{t("trade.wholesalePrice")}</span>
          <input
            inputMode="numeric"
            value={form.wholesalePrice}
            onChange={(e) => setForm({ ...form, wholesalePrice: e.target.value })}
          />
        </label>
        <label>
          <span>{t("trade.variantStock")}</span>
          <input inputMode="decimal" value={form.stock} onChange={(e) => setForm({ ...form, stock: e.target.value })} />
        </label>
        <label className="customer-active-toggle">
          <input
            type="checkbox"
            checked={form.isActive}
            onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
          />
          {t("settings.active")}
        </label>
      </div>
      <div className="customer-form-actions">
        <button className="admin-primary" type="button" onClick={() => void save()} disabled={busy}>
          <Plus size={16} />
          {form.id ? t("trade.saveVariant") : t("trade.addVariant")}
        </button>
        {form.id && (
          <button className="form-secondary-action" type="button" onClick={() => setForm(emptyForm())}>
            {t("common.cancel")}
          </button>
        )}
      </div>
      {note && <p className="admin-provision-note">{note}</p>}
    </section>
  );
}
