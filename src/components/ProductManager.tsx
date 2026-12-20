import { Boxes, Layers3, Pencil, Plus, ScanLine, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useHardwareScanner } from "../hooks/useHardwareScanner";
import { useT } from "../i18n/language";
import type { Translator } from "../i18n/strings";
import { isSupabaseUuid, listRetiredProducts, setProductActiveInSupabase } from "../services/catalogService";
import { paginateProducts } from "../utils/productTable";
import { queueCatalogOperation } from "../services/offlineQueue";
import { isSupabaseConfigured } from "../services/supabase";
import { syncQueuedCatalogOperations } from "../services/syncService";
import { ProductCsvPanel } from "./ProductCsvPanel";
import { VariantEditor } from "./VariantEditor";
import { ScannerModal } from "./ScannerModal";
import { usePOSStore } from "../stores/posStore";
import type { Product, TrackingMode } from "../types/pos";
import { formatMoney, yangonBusinessDate } from "../utils/currency";
import { fefoLots } from "../utils/expiry";
import { normalizeScannedCode, scannedCodeCandidates, scannedCodeMatches } from "../utils/scanner";
import { playScanSound, primeScanSound } from "../utils/scanSound";

type ProductCodeType = "barcode" | "qr";

function emptyProductForm(counterId: string): {
  name: string;
  nameMm: string;
  sku: string;
  barcode: string;
  codeType: ProductCodeType;
  category: string;
  counterId: string;
  price: string;
  cost: string;
  stock: string;
  lowStockThreshold: string;
  unitLabel: string;
  shelfCode: string;
  wholesalePrice: string;
  packLabel: string;
  packSize: string;
  packPrice: string;
  packBarcode: string;
  expiryDate: string;
  trackingModes: TrackingMode[];
} {
  return {
    name: "",
    nameMm: "",
    sku: "",
    barcode: "",
    codeType: "barcode" as ProductCodeType,
    category: "",
    counterId,
    price: "",
    cost: "",
    stock: "",
    lowStockThreshold: "5",
    unitLabel: "pcs",
    shelfCode: "",
    wholesalePrice: "",
    packLabel: "",
    packSize: "",
    packPrice: "",
    packBarcode: "",
    expiryDate: "",
    trackingModes: ["simple"]
  };
}

function productToForm(product: Product): ReturnType<typeof emptyProductForm> {
  const isQrOnly = Boolean(product.qrCode && !product.barcode);
  return {
    ...emptyProductForm(product.counterId),
    name: product.name,
    nameMm: product.nameMm ?? "",
    sku: product.sku,
    barcode: isQrOnly ? product.qrCode ?? "" : product.barcode ?? "",
    codeType: isQrOnly ? "qr" as ProductCodeType : "barcode" as ProductCodeType,
    category: product.category,
    counterId: product.counterId,
    price: String(product.price),
    cost: String(product.cost),
    stock: String(product.stock),
    lowStockThreshold: String(product.lowStockThreshold),
    unitLabel: product.unitLabel ?? "pcs",
    shelfCode: product.shelfCode ?? "",
    wholesalePrice: product.wholesalePrice !== undefined ? String(product.wholesalePrice) : "",
    packLabel: product.packLabel ?? "",
    packSize: product.packSize !== undefined ? String(product.packSize) : "",
    packPrice: product.packPrice !== undefined ? String(product.packPrice) : "",
    packBarcode: product.packBarcode ?? "",
    // Product edits must never erase existing tracking configuration.
    trackingModes: product.trackingModes.length ? [...product.trackingModes] : ["simple"]
  };
}

function trackingModelLabel(modes: TrackingMode[], t: Translator) {
  const activeModes = modes.filter((mode) => mode !== "simple");
  if (!activeModes.length) {
    return t("products.trackingStandard");
  }
  if (activeModes.includes("batch") || activeModes.includes("expiry")) {
    return t("products.trackingBatchExpiry");
  }
  if (activeModes.includes("serial") || activeModes.includes("warranty")) {
    return t("products.trackingSerialWarranty");
  }
  if (activeModes.includes("variant")) {
    return t("products.trackingVariants");
  }
  return t("products.trackingConfigured");
}

export function ProductManager() {
  const t = useT();
  const [query, setQuery] = useState("");
  const [scannerOpen, setScannerOpen] = useState(false);
  const barcodeInputRef = useRef<HTMLInputElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const products = usePOSStore((state) => state.products);
  const counters = usePOSStore((state) => state.counters);
  const activeCounterId = usePOSStore((state) => state.activeCounterId);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const forceOffline = usePOSStore((state) => state.forceOffline);
  const setActiveCounter = usePOSStore((state) => state.setActiveCounter);
  const createProduct = usePOSStore((state) => state.createProduct);
  const updateProduct = usePOSStore((state) => state.updateProduct);
  const setProductActive = usePOSStore((state) => state.setProductActive);
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const storeId = clients.find((client) => client.id === activeClientId)?.storeId ?? "";
  const defaultCounterId = activeCounterId === "all" ? counters[0]?.id ?? "general" : activeCounterId;
  const [form, setForm] = useState(() => emptyProductForm(defaultCounterId));
  const [formNote, setFormNote] = useState("");
  const [editingProductId, setEditingProductId] = useState<string | null>(null);
  const [showRetired, setShowRetired] = useState(false);
  const [retiredProducts, setRetiredProducts] = useState<Product[]>([]);
  const [tablePage, setTablePage] = useState(1);
  const [retireBusyId, setRetireBusyId] = useState("");
  const editingProduct = products.find((product) => product.id === editingProductId);

  // Retired products leave the owner catalog RPC, so the restore list is
  // loaded separately (plus any locally retired rows not yet refreshed).
  useEffect(() => {
    if (!showRetired || !isSupabaseConfigured || !isSupabaseUuid(storeId)) return;
    let cancelled = false;
    void listRetiredProducts(storeId, activeBranchId).then((result) => {
      if (cancelled) return;
      if (result.products) setRetiredProducts(result.products);
      else if (result.error) setFormNote(result.error);
    });
    return () => {
      cancelled = true;
    };
  }, [activeBranchId, showRetired, storeId]);

  useEffect(() => {
    setTablePage(1);
  }, [activeCounterId, query, showRetired]);

  const rows = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const visible = showRetired
      ? [
          ...products.filter((product) => product.isActive === false),
          ...retiredProducts.filter(
            (retired) => !products.some((product) => product.id === retired.id)
          )
        ]
      : products.filter((product) => product.isActive !== false);
    return visible.filter((product) => {
      const matchesCounter = activeCounterId === "all" || product.counterId === activeCounterId;
      const matchesQuery =
        !normalized ||
        product.name.toLowerCase().includes(normalized) ||
        product.nameMm?.toLowerCase().includes(normalized) ||
        product.sku.toLowerCase().includes(normalized) ||
        product.barcode?.toLowerCase().includes(normalized) ||
        product.qrCode?.toLowerCase().includes(normalized) ||
        product.category.toLowerCase().includes(normalized);
      return matchesCounter && matchesQuery;
    });
  }, [activeCounterId, products, query, retiredProducts, showRetired]);
  const productPage = paginateProducts(rows, tablePage);

  const lowStock = rows.filter((product) => product.stock <= product.lowStockThreshold).length;
  const stockUnits = rows.reduce((sum, product) => sum + product.stock, 0);
  const inventoryValue = rows.reduce((sum, product) => sum + product.stock * product.cost, 0);
  const retailValue = rows.reduce((sum, product) => sum + product.stock * product.price, 0);
  const stockMargin = retailValue > 0 ? Math.round(((retailValue - inventoryValue) / retailValue) * 100) : 0;
  const cameraScanEnabled = enabledModules.includes("camera_scan");
  const hardwareScanEnabled = enabledModules.includes("hardware_scan");

  useEffect(() => {
    barcodeInputRef.current?.focus();
  }, []);

  const cancelProductEdit = () => {
    setEditingProductId(null);
    setForm(emptyProductForm(defaultCounterId));
    setFormNote("");
    window.requestAnimationFrame(() => barcodeInputRef.current?.focus());
  };

  const startProductEdit = (product: Product) => {
    setEditingProductId(product.id);
    setForm(productToForm(product));
    setFormNote(t("products.editingNote", { name: product.name }));
    window.requestAnimationFrame(() => nameInputRef.current?.focus());
  };

  const submitProduct = async () => {
    const name = form.name.trim();
    const sku = form.sku.trim();
    const code = normalizeScannedCode(form.barcode);
    const barcode = form.codeType === "barcode" ? code : undefined;
    const qrCode = form.codeType === "qr" ? code : undefined;
    const price = Number(form.price);
    const cost = Number(form.cost || 0);
    const stock = Number(form.stock || 0);
    const lowStockThreshold = Number(form.lowStockThreshold || 0);
    if (
      !name ||
      !sku ||
      !form.price.trim() ||
      !Number.isFinite(price) ||
      price < 0 ||
      !Number.isFinite(cost) ||
      cost < 0 ||
      !Number.isFinite(lowStockThreshold) ||
      lowStockThreshold < 0 ||
      (!editingProduct && (!Number.isFinite(stock) || stock < 0))
    ) {
      setFormNote(t("products.invalidForm"));
      return;
    }
    if (!editingProduct && form.expiryDate && !(stock > 0)) {
      setFormNote(t("products.expiryNeedsStock"));
      return;
    }
    if (editingProductId && !editingProduct) {
      cancelProductEdit();
      setFormNote(t("products.noLongerAvailable"));
      return;
    }
    const incomingCodeCandidates = Array.from(
      new Set([...scannedCodeCandidates(sku), ...scannedCodeCandidates(code)])
    );
    const duplicate = products.find((product) => {
      if (product.id === editingProduct?.id) {
        return false;
      }
      const productCodeMatches = [product.sku, product.barcode, product.qrCode].some((existingCode) =>
        scannedCodeMatches(existingCode, incomingCodeCandidates)
      );
      const variantCodeMatches = product.variants?.some(
        (variant) =>
          scannedCodeMatches(variant.sku, incomingCodeCandidates) ||
          scannedCodeMatches(variant.barcode, incomingCodeCandidates)
      );
      return productCodeMatches || variantCodeMatches;
    });
    if (duplicate) {
      setFormNote(t("products.duplicateCode", { name: duplicate.name }));
      return;
    }

    const product = editingProduct
      ? updateProduct(editingProduct.id, {
          name,
          nameMm: form.nameMm,
          sku,
          barcode,
          qrCode,
          counterId: form.counterId || defaultCounterId,
          category: form.category || "General",
          price,
          cost,
          lowStockThreshold: Number.isNaN(lowStockThreshold) ? 0 : lowStockThreshold,
          unitLabel: form.unitLabel,
          shelfCode: form.shelfCode,
          wholesalePrice: form.wholesalePrice.trim() ? Number(form.wholesalePrice) : undefined,
          packLabel: form.packLabel.trim() || undefined,
          packSize: form.packSize.trim() ? Number(form.packSize) : undefined,
          packPrice: form.packPrice.trim() ? Number(form.packPrice) : undefined,
          packBarcode: form.packBarcode.trim() || undefined,
          trackingModes: form.trackingModes,
          color: editingProduct.color
        })
      : createProduct({
          name,
          nameMm: form.nameMm,
          sku,
          barcode,
          qrCode,
          counterId: form.counterId || defaultCounterId,
          category: form.category || "General",
          price,
          cost,
          stock: Number.isNaN(stock) ? 0 : stock,
          lowStockThreshold: Number.isNaN(lowStockThreshold) ? 0 : lowStockThreshold,
          unitLabel: form.unitLabel,
          shelfCode: form.shelfCode,
          wholesalePrice: form.wholesalePrice.trim() ? Number(form.wholesalePrice) : undefined,
          // Pack/carton setup lives in product edit (advanced); creating a
          // product never sets pack fields.
          openingExpiryDate: form.expiryDate || undefined,
          trackingModes: form.trackingModes
        });

    if (!product) {
      setFormNote(t("products.updateFailed"));
      return;
    }

    const wasEditing = Boolean(editingProduct);
    let syncNote = wasEditing
      ? t("products.updatedLocally", { name: product.name })
      : t("products.createdLocally", { name: product.name });
    if (isSupabaseConfigured && product.storeId && isSupabaseUuid(product.storeId)) {
      try {
        await queueCatalogOperation(
          wasEditing
            ? {
                localId: `product-update:${product.id}:${crypto.randomUUID()}`,
                storeId: product.storeId,
                operation: "product_update",
                payload: product,
                createdAt: new Date().toISOString(),
                syncStatus: "queued"
              }
            : {
                localId: `product:${product.id}`,
                storeId: product.storeId,
                operation: "product_create",
                payload: product,
                createdAt: new Date().toISOString(),
                syncStatus: "queued"
              }
        );

        if (!forceOffline && navigator.onLine) {
          const result = await syncQueuedCatalogOperations(product.storeId);
          syncNote = result.failed || result.skippedReason || result.synced === 0
            ? result.lastError
              ? t("products.savedQueuedError", { name: product.name, message: result.lastError })
              : t("products.savedQueuedRetry", { name: product.name })
            : wasEditing
              ? t("products.updatedSynced", { name: product.name })
              : t("products.createdSynced", { name: product.name, stock: product.stock });
        } else {
          syncNote = t("products.savedQueued", { name: product.name });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : t("owner.localQueueUnavailable");
        syncNote = t("products.queueFailed", { name: product.name, message });
      }
    }
    setEditingProductId(null);
    setForm(emptyProductForm(product.counterId));
    window.requestAnimationFrame(() => barcodeInputRef.current?.focus());
    setFormNote(syncNote);
  };

  const toggleProductActive = async (product: Product) => {
    const nextActive = product.isActive === false;
    if (!window.confirm(t(nextActive ? "products.restoreConfirm" : "products.retireConfirm", { name: product.name }))) {
      return;
    }
    setRetireBusyId(product.id);
    try {
      if (isSupabaseConfigured && isSupabaseUuid(storeId) && isSupabaseUuid(product.id)) {
        const result = await setProductActiveInSupabase(storeId, product.id, nextActive);
        if (result.error || result.skippedReason) {
          setFormNote(t("products.retireFailed", { name: product.name, message: result.error ?? result.skippedReason ?? "" }));
          return;
        }
      }
      setProductActive(product.id, nextActive);
      setRetiredProducts((current) =>
        nextActive
          ? current.filter((item) => item.id !== product.id)
          : [{ ...product, isActive: false }, ...current.filter((item) => item.id !== product.id)]
      );
      if (editingProductId === product.id && !nextActive) cancelProductEdit();
      setFormNote(t(nextActive ? "products.restoredDone" : "products.retiredDone", { name: product.name }));
    } finally {
      setRetireBusyId("");
    }
  };

  const handleProductBarcodeScan = useCallback((code: string) => {
    const scannedCode = normalizeScannedCode(code);
    if (!scannedCode) {
      return;
    }

    const candidates = scannedCodeCandidates(scannedCode);
    const existingProduct = products.find((product) => {
      if (product.id === editingProductId) {
        return false;
      }

      return (
        scannedCodeMatches(product.barcode, candidates) ||
        scannedCodeMatches(product.qrCode, candidates) ||
        scannedCodeMatches(product.sku, candidates) ||
        product.variants?.some(
          (variant) =>
            scannedCodeMatches(variant.sku, candidates) ||
            scannedCodeMatches(variant.barcode, candidates)
        )
      );
    });

    setForm((current) => ({
      ...current,
      barcode: scannedCode,
      sku: current.sku.trim() ? current.sku : scannedCode
    }));
    setFormNote(
      existingProduct
        ? t("products.scannedExists", { name: existingProduct.name })
        : editingProduct
          ? t("products.scannedReview")
          : t("products.scannedAdd")
    );
    void playScanSound(existingProduct ? "error" : "success");
    setScannerOpen(false);
    window.requestAnimationFrame(() => nameInputRef.current?.focus());
  }, [editingProduct, editingProductId, products, t]);

  useHardwareScanner({
    enabled: hardwareScanEnabled,
    onScan: handleProductBarcodeScan
  });

  return (
    <section className="manager-shell">
      <div className="manager-summary">
        <div>
          <Boxes size={20} />
          <span>{t("nav.products")}</span>
          <strong>{rows.length}</strong>
        </div>
        <div>
          <Layers3 size={20} />
          <span>{t("owner.lowStock")}</span>
          <strong>{lowStock}</strong>
        </div>
        <div>
          <Layers3 size={20} />
          <span>{t("owner.stockUnits")}</span>
          <strong>{stockUnits}</strong>
        </div>
        <div>
          <Layers3 size={20} />
          <span>{t("owner.stockMargin")}</span>
          <strong>{stockMargin}%</strong>
        </div>
        <div>
          <Layers3 size={20} />
          <span>{t("owner.costValue")}</span>
          <strong>{formatMoney(inventoryValue)}</strong>
        </div>
        <div>
          <Layers3 size={20} />
          <span>{t("owner.retailValue")}</span>
          <strong>{formatMoney(retailValue)}</strong>
        </div>
      </div>

      <article className="product-create-panel">
        <header>
          {editingProduct ? <Pencil size={20} /> : <Plus size={20} />}
          <strong>{editingProduct ? t("products.editProduct", { name: editingProduct.name }) : t("products.createProduct")}</strong>
        </header>
        <div className="product-form-grid">
          <input
            ref={nameInputRef}
            value={form.name}
            onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
            placeholder={t("products.namePlaceholder")}
          />
          <input
            value={form.nameMm}
            maxLength={160}
            onChange={(event) => setForm((current) => ({ ...current, nameMm: event.target.value }))}
            placeholder={t("products.nameMmPlaceholder")}
          />
          <input
            value={form.sku}
            onChange={(event) => setForm((current) => ({ ...current, sku: event.target.value }))}
            placeholder={t("products.skuPlaceholder")}
          />
          <label className="product-scan-field">
            <select
              value={form.codeType}
              onChange={(event) =>
                setForm((current) => ({ ...current, codeType: event.target.value as ProductCodeType }))
              }
              aria-label={t("products.codeTypeLabel")}
            >
              <option value="barcode">{t("products.barcodeOption")}</option>
              <option value="qr">{t("products.qrOption")}</option>
            </select>
            <input
              ref={barcodeInputRef}
              value={form.barcode}
              onChange={(event) => setForm((current) => ({ ...current, barcode: event.target.value }))}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  handleProductBarcodeScan(form.barcode);
                }
              }}
              placeholder={t("products.barcodePlaceholder")}
            />
            {cameraScanEnabled && (
              <button
                type="button"
                onClick={() => {
                  primeScanSound();
                  setScannerOpen(true);
                }}
                title={t("products.scanBarcode")}
              >
                <ScanLine size={18} />
              </button>
            )}
          </label>
          <input
            value={form.category}
            onChange={(event) => setForm((current) => ({ ...current, category: event.target.value }))}
            placeholder={t("payout.category")}
          />
          <select
            value={form.counterId}
            onChange={(event) => setForm((current) => ({ ...current, counterId: event.target.value }))}
          >
            {counters.map((counter) => (
              <option key={counter.id} value={counter.id}>
                {counter.name}
              </option>
            ))}
          </select>
          <input
            inputMode="numeric"
            type="number"
            min="0"
            value={form.cost}
            onChange={(event) => setForm((current) => ({ ...current, cost: event.target.value }))}
            placeholder={t("owner.unitCost")}
          />
          <input
            inputMode="numeric"
            type="number"
            min="0"
            value={form.price}
            onChange={(event) => setForm((current) => ({ ...current, price: event.target.value }))}
            placeholder={t("owner.sellingPrice")}
          />
          <input
            inputMode="numeric"
            type="number"
            min="0"
            value={form.stock}
            disabled={Boolean(editingProduct)}
            onChange={(event) => setForm((current) => ({ ...current, stock: event.target.value }))}
            placeholder={editingProduct ? t("products.useStockWorkspace") : t("products.openingStock")}
            title={editingProduct ? t("products.stockEditTitle") : undefined}
          />
          <input
            inputMode="numeric"
            type="number"
            min="0"
            value={form.lowStockThreshold}
            onChange={(event) => setForm((current) => ({ ...current, lowStockThreshold: event.target.value }))}
            placeholder={t("products.lowStockAlert")}
          />
          <input
            value={form.unitLabel}
            maxLength={24}
            onChange={(event) => setForm((current) => ({ ...current, unitLabel: event.target.value }))}
            placeholder={t("products.unitPlaceholder")}
          />
          <input
            value={form.shelfCode}
            maxLength={40}
            onChange={(event) => setForm((current) => ({ ...current, shelfCode: event.target.value }))}
            placeholder={t("products.shelfPlaceholder")}
          />
          <input
            inputMode="numeric" type="number" min="0" value={form.wholesalePrice}
            onChange={(event) => setForm((current) => ({ ...current, wholesalePrice: event.target.value }))}
            placeholder={t("trade.wholesalePrice")}
          />
          {!editingProduct && (
            <label className="product-expiry-field">
              <span>{t("products.expiryDate")}</span>
              <input
                type="date"
                value={form.expiryDate}
                onChange={(event) => setForm((current) => ({ ...current, expiryDate: event.target.value }))}
                aria-label={t("products.expiryDate")}
              />
            </label>
          )}
          {editingProduct && (
            <>
              <span className="product-form-section">{t("products.packAdvanced")}</span>
              <input
                value={form.packLabel} maxLength={40}
                onChange={(event) => setForm((current) => ({ ...current, packLabel: event.target.value }))}
                placeholder={t("trade.packLabel")}
              />
              <input
                inputMode="numeric" type="number" min="0" value={form.packSize}
                onChange={(event) => setForm((current) => ({ ...current, packSize: event.target.value }))}
                placeholder={t("trade.packSize")}
              />
              <input
                inputMode="numeric" type="number" min="0" value={form.packPrice}
                onChange={(event) => setForm((current) => ({ ...current, packPrice: event.target.value }))}
                placeholder={t("trade.packPrice")}
              />
              <input
                value={form.packBarcode} maxLength={80}
                onChange={(event) => setForm((current) => ({ ...current, packBarcode: event.target.value }))}
                placeholder={t("trade.packBarcode")}
              />
            </>
          )}
        </div>
        <div className="product-form-actions">
          <button className="admin-primary" type="button" onClick={() => void submitProduct()}>
            {editingProduct ? <Pencil size={18} /> : <Plus size={18} />}
            {editingProduct ? t("products.saveChanges") : t("products.addProduct")}
          </button>
          {editingProduct && (
            <button className="form-secondary-action" type="button" onClick={cancelProductEdit}>
              <X size={18} />
              {t("products.cancelEdit")}
            </button>
          )}
        </div>
        {formNote && <p className="admin-provision-note">{formNote}</p>}
      </article>

      {editingProduct && enabledModules.includes("variants") && <VariantEditor product={editingProduct} />}

      <ProductCsvPanel />

      <div className="terminal-toolbar">
        <label className="search-field">
          <Search size={18} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("products.findProduct")} />
        </label>
        <button
          className="form-secondary-action"
          type="button"
          aria-pressed={showRetired}
          onClick={() => setShowRetired((current) => !current)}
        >
          {showRetired ? t("products.hideRetired") : t("products.showRetired")}
        </button>
      </div>

      <div className="counter-tabs">
        <button
          className={activeCounterId === "all" ? "active" : ""}
          type="button"
          onClick={() => setActiveCounter("all")}
        >
          {t("sell.all")}
        </button>
        {counters.map((counter) => (
          <button
            key={counter.id}
            className={activeCounterId === counter.id ? "active" : ""}
            type="button"
            onClick={() => setActiveCounter(counter.id)}
            style={{ "--counter-color": counter.accent } as CSSProperties}
          >
            {counter.name}
          </button>
        ))}
      </div>

      <div className="product-table">
        <table>
          <thead>
            <tr>
              <th>{t("owner.product")}</th>
              <th>{t("products.skuCode")}</th>
              <th>{t("products.stockModel")}</th>
              <th>{t("nav.stock")}</th>
              <th>{t("owner.cost")}</th>
              <th>{t("sell.price")}</th>
              <th>{t("owner.margin")}</th>
              <th>{t("owner.stockValue")}</th>
              <th aria-label={t("owner.actions")} />
            </tr>
          </thead>
          <tbody>
            {productPage.pageItems.map((product) => (
              <tr key={product.id}>
                <td>
                  <strong>{product.name}</strong>
                  <span>{[product.nameMm, product.category].filter(Boolean).join(" · ")}</span>
                </td>
                <td>
                  <strong>{product.sku}</strong>
                  <span>{product.barcode ?? product.qrCode ?? t("products.noCode")}</span>
                </td>
                <td>
                  <span className="stock-model-badge">
                    {trackingModelLabel(product.trackingModes, t)}
                  </span>
                </td>
                <td className={product.stock <= product.lowStockThreshold ? "table-low" : ""}>
                  {product.stock} {product.unitLabel ?? "pcs"}
                  {product.shelfCode && <span>{product.shelfCode}</span>}
                  {(() => {
                    const earliest = fefoLots(product.lots).find((lot) => lot.expiryDate);
                    if (!earliest?.expiryDate) return null;
                    const expired = earliest.expiryDate < yangonBusinessDate();
                    return (
                      <span className={expired ? "table-low" : undefined}>
                        {t("products.expiryOn", { date: earliest.expiryDate })}
                      </span>
                    );
                  })()}
                </td>
                <td>{formatMoney(product.cost)}</td>
                <td>{formatMoney(product.price)}</td>
                <td>
                  <strong>{formatMoney(product.price - product.cost)}</strong>
                  <span>{product.price > 0 ? `${Math.round(((product.price - product.cost) / product.price) * 100)}%` : "0%"}</span>
                </td>
                <td>{formatMoney(product.stock * product.cost)}</td>
                <td className="product-table-actions">
                  {product.isActive !== false && (
                    <button
                      className="table-action"
                      type="button"
                      onClick={() => startProductEdit(product)}
                      aria-label={t("products.editProduct", { name: product.name })}
                    >
                      <Pencil size={16} />
                      {t("owner.edit")}
                    </button>
                  )}
                  <button
                    className="table-action"
                    type="button"
                    disabled={retireBusyId === product.id}
                    onClick={() => void toggleProductActive(product)}
                  >
                    {product.isActive === false ? t("products.restore") : t("products.retire")}
                  </button>
                  {product.isActive === false && <span className="stock-model-badge">{t("products.retired")}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="product-table-pagination">
        <span>{t("products.pageInfo", { from: productPage.from, to: productPage.to, total: productPage.total })}</span>
        <button
          className="form-secondary-action"
          type="button"
          disabled={productPage.page <= 1}
          onClick={() => setTablePage(productPage.page - 1)}
        >
          {t("products.prevPage")}
        </button>
        <span>{productPage.page} / {productPage.pageCount}</span>
        <button
          className="form-secondary-action"
          type="button"
          disabled={productPage.page >= productPage.pageCount}
          onClick={() => setTablePage(productPage.page + 1)}
        >
          {t("products.nextPage")}
        </button>
      </div>

      <ScannerModal
        open={cameraScanEnabled && scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScan={handleProductBarcodeScan}
        title={t("products.scanTitle")}
        manualPlaceholder={t("products.scanManualPlaceholder")}
        manualActionLabel={t("products.useCode")}
      />
    </section>
  );
}
