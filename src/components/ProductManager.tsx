import { Boxes, Layers3, Pencil, Plus, ScanLine, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useHardwareScanner } from "../hooks/useHardwareScanner";
import { isSupabaseUuid } from "../services/catalogService";
import { queueCatalogOperation } from "../services/offlineQueue";
import { isSupabaseConfigured } from "../services/supabase";
import { syncQueuedCatalogOperations } from "../services/syncService";
import { ProductCsvPanel } from "./ProductCsvPanel";
import { ScannerModal } from "./ScannerModal";
import { usePOSStore } from "../stores/posStore";
import type { Product, TrackingMode } from "../types/pos";
import { formatMoney } from "../utils/currency";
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
    // Product edits must never erase existing tracking configuration.
    trackingModes: product.trackingModes.length ? [...product.trackingModes] : ["simple"]
  };
}

function trackingModelLabel(modes: TrackingMode[]) {
  const activeModes = modes.filter((mode) => mode !== "simple");
  if (!activeModes.length) {
    return "Standard";
  }
  if (activeModes.includes("batch") || activeModes.includes("expiry")) {
    return "Batch / expiry";
  }
  if (activeModes.includes("serial") || activeModes.includes("warranty")) {
    return "Serial / warranty";
  }
  if (activeModes.includes("variant")) {
    return "Variants";
  }
  return "Configured";
}

export function ProductManager() {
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
  const defaultCounterId = activeCounterId === "all" ? counters[0]?.id ?? "general" : activeCounterId;
  const [form, setForm] = useState(() => emptyProductForm(defaultCounterId));
  const [formNote, setFormNote] = useState("");
  const [editingProductId, setEditingProductId] = useState<string | null>(null);
  const editingProduct = products.find((product) => product.id === editingProductId);

  const rows = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return products.filter((product) => {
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
  }, [activeCounterId, products, query]);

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
    setFormNote(`Editing ${product.name}. Change stock from the Stock workspace so the audit trail stays complete.`);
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
      setFormNote("Enter a name, SKU, price, and valid non-negative values.");
      return;
    }
    if (editingProductId && !editingProduct) {
      cancelProductEdit();
      setFormNote("That product is no longer available. Refresh the catalog and try again.");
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
      setFormNote(`This SKU, barcode, or QR code already exists on ${duplicate.name}.`);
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
          trackingModes: form.trackingModes
        });

    if (!product) {
      setFormNote("Could not update this product. Refresh the catalog and try again.");
      return;
    }

    const wasEditing = Boolean(editingProduct);
    let syncNote = `${product.name} ${wasEditing ? "updated" : "created"} locally.`;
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
            ? `${product.name} is saved locally and queued for Supabase. ${result.lastError ?? "Sync will retry later."}`
            : wasEditing
              ? `${product.name} updated and synced.`
              : `${product.name} created and synced with ${product.stock} stock.`;
        } else {
          syncNote = `${product.name} is saved locally and queued for Supabase.`;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "Local queue unavailable.";
        syncNote = `${product.name} is saved locally. Could not queue the Supabase sync: ${message}`;
      }
    }
    setEditingProductId(null);
    setForm(emptyProductForm(product.counterId));
    window.requestAnimationFrame(() => barcodeInputRef.current?.focus());
    setFormNote(syncNote);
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
        ? `Scanned code already exists on ${existingProduct.name}.`
        : editingProduct
          ? "Barcode scanned. Review the product details, then save changes."
          : "Barcode scanned. Add product details."
    );
    void playScanSound(existingProduct ? "error" : "success");
    setScannerOpen(false);
    window.requestAnimationFrame(() => nameInputRef.current?.focus());
  }, [editingProduct, editingProductId, products]);

  useHardwareScanner({
    enabled: hardwareScanEnabled,
    onScan: handleProductBarcodeScan
  });

  return (
    <section className="manager-shell">
      <div className="manager-summary">
        <div>
          <Boxes size={20} />
          <span>Products</span>
          <strong>{rows.length}</strong>
        </div>
        <div>
          <Layers3 size={20} />
          <span>Low stock</span>
          <strong>{lowStock}</strong>
        </div>
        <div>
          <Layers3 size={20} />
          <span>Stock units</span>
          <strong>{stockUnits}</strong>
        </div>
        <div>
          <Layers3 size={20} />
          <span>Stock margin</span>
          <strong>{stockMargin}%</strong>
        </div>
        <div>
          <Layers3 size={20} />
          <span>Cost value</span>
          <strong>{formatMoney(inventoryValue)}</strong>
        </div>
        <div>
          <Layers3 size={20} />
          <span>Retail value</span>
          <strong>{formatMoney(retailValue)}</strong>
        </div>
      </div>

      <article className="product-create-panel">
        <header>
          {editingProduct ? <Pencil size={20} /> : <Plus size={20} />}
          <strong>{editingProduct ? `Edit ${editingProduct.name}` : "Create product"}</strong>
        </header>
        <div className="product-form-grid">
          <input
            ref={nameInputRef}
            value={form.name}
            onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
            placeholder="Product name"
          />
          <input
            value={form.nameMm}
            maxLength={160}
            onChange={(event) => setForm((current) => ({ ...current, nameMm: event.target.value }))}
            placeholder="Myanmar name (optional)"
          />
          <input
            value={form.sku}
            onChange={(event) => setForm((current) => ({ ...current, sku: event.target.value }))}
            placeholder="SKU / item code"
          />
          <label className="product-scan-field">
            <select
              value={form.codeType}
              onChange={(event) =>
                setForm((current) => ({ ...current, codeType: event.target.value as ProductCodeType }))
              }
              aria-label="Product code type"
            >
              <option value="barcode">Barcode</option>
              <option value="qr">QR code</option>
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
              placeholder="Barcode / QR code"
            />
            {cameraScanEnabled && (
              <button
                type="button"
                onClick={() => {
                  primeScanSound();
                  setScannerOpen(true);
                }}
                title="Scan barcode"
              >
                <ScanLine size={18} />
              </button>
            )}
          </label>
          <input
            value={form.category}
            onChange={(event) => setForm((current) => ({ ...current, category: event.target.value }))}
            placeholder="Category"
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
            placeholder="Unit cost"
          />
          <input
            inputMode="numeric"
            type="number"
            min="0"
            value={form.price}
            onChange={(event) => setForm((current) => ({ ...current, price: event.target.value }))}
            placeholder="Selling price"
          />
          <input
            inputMode="numeric"
            type="number"
            min="0"
            value={form.stock}
            disabled={Boolean(editingProduct)}
            onChange={(event) => setForm((current) => ({ ...current, stock: event.target.value }))}
            placeholder={editingProduct ? "Use Stock workspace" : "Opening stock"}
            title={editingProduct ? "Change quantity from the Stock workspace so the audit trail remains complete." : undefined}
          />
          <input
            inputMode="numeric"
            type="number"
            min="0"
            value={form.lowStockThreshold}
            onChange={(event) => setForm((current) => ({ ...current, lowStockThreshold: event.target.value }))}
            placeholder="Low stock alert"
          />
          <input
            value={form.unitLabel}
            maxLength={24}
            onChange={(event) => setForm((current) => ({ ...current, unitLabel: event.target.value }))}
            placeholder="Unit (pcs, box, bottle)"
          />
          <input
            value={form.shelfCode}
            maxLength={40}
            onChange={(event) => setForm((current) => ({ ...current, shelfCode: event.target.value }))}
            placeholder="Shelf / bin code"
          />
        </div>
        <div className="product-form-actions">
          <button className="admin-primary" type="button" onClick={() => void submitProduct()}>
            {editingProduct ? <Pencil size={18} /> : <Plus size={18} />}
            {editingProduct ? "Save product changes" : "Add product"}
          </button>
          {editingProduct && (
            <button className="form-secondary-action" type="button" onClick={cancelProductEdit}>
              <X size={18} />
              Cancel edit
            </button>
          )}
        </div>
        {formNote && <p className="admin-provision-note">{formNote}</p>}
      </article>

      <ProductCsvPanel />

      <div className="terminal-toolbar">
        <label className="search-field">
          <Search size={18} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Find product" />
        </label>
      </div>

      <div className="counter-tabs">
        <button
          className={activeCounterId === "all" ? "active" : ""}
          type="button"
          onClick={() => setActiveCounter("all")}
        >
          All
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
              <th>Product</th>
              <th>SKU / code</th>
              <th>Stock model</th>
              <th>Stock</th>
              <th>Cost</th>
              <th>Price</th>
              <th>Margin</th>
              <th>Stock value</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {rows.map((product) => (
              <tr key={product.id}>
                <td>
                  <strong>{product.name}</strong>
                  <span>{[product.nameMm, product.category].filter(Boolean).join(" · ")}</span>
                </td>
                <td>
                  <strong>{product.sku}</strong>
                  <span>{product.barcode ?? product.qrCode ?? "No code"}</span>
                </td>
                <td>
                  <span className="stock-model-badge">
                    {trackingModelLabel(product.trackingModes)}
                  </span>
                </td>
                <td className={product.stock <= product.lowStockThreshold ? "table-low" : ""}>
                  {product.stock} {product.unitLabel ?? "pcs"}
                  {product.shelfCode && <span>{product.shelfCode}</span>}
                </td>
                <td>{formatMoney(product.cost)}</td>
                <td>{formatMoney(product.price)}</td>
                <td>
                  <strong>{formatMoney(product.price - product.cost)}</strong>
                  <span>{product.price > 0 ? `${Math.round(((product.price - product.cost) / product.price) * 100)}%` : "0%"}</span>
                </td>
                <td>{formatMoney(product.stock * product.cost)}</td>
                <td className="product-table-actions">
                  <button
                    className="table-action"
                    type="button"
                    onClick={() => startProductEdit(product)}
                    aria-label={`Edit ${product.name}`}
                  >
                    <Pencil size={16} />
                    Edit
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ScannerModal
        open={cameraScanEnabled && scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScan={handleProductBarcodeScan}
        title="Scan product barcode"
        manualPlaceholder="Type barcode or QR code"
        manualActionLabel="Use code"
      />
    </section>
  );
}
