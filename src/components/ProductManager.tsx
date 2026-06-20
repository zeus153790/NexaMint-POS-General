import { Boxes, Layers3, Plus, ScanLine, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useHardwareScanner } from "../hooks/useHardwareScanner";
import { saveProductToSupabase } from "../services/catalogService";
import { CounterManager } from "./CounterManager";
import { ScannerModal } from "./ScannerModal";
import { usePOSStore } from "../stores/posStore";
import type { TrackingMode } from "../types/pos";
import { formatMoney } from "../utils/currency";
import { normalizeScannedCode, scannedCodeCandidates, scannedCodeMatches } from "../utils/scanner";
import { playScanSound, primeScanSound } from "../utils/scanSound";

const trackingOptions: TrackingMode[] = ["simple", "variant", "batch", "expiry", "serial", "warranty"];

function emptyProductForm(counterId: string) {
  return {
    name: "",
    sku: "",
    barcode: "",
    category: "",
    counterId,
    price: "",
    cost: "",
    stock: "",
    lowStockThreshold: "5",
    trackingModes: ["simple"] as TrackingMode[]
  };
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
  const setActiveCounter = usePOSStore((state) => state.setActiveCounter);
  const createProduct = usePOSStore((state) => state.createProduct);
  const defaultCounterId = activeCounterId === "all" ? counters[0]?.id ?? "general" : activeCounterId;
  const [form, setForm] = useState(() => emptyProductForm(defaultCounterId));
  const [formNote, setFormNote] = useState("");

  const rows = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return products.filter((product) => {
      const matchesCounter = activeCounterId === "all" || product.counterId === activeCounterId;
      const matchesQuery =
        !normalized ||
        product.name.toLowerCase().includes(normalized) ||
        product.sku.toLowerCase().includes(normalized) ||
        product.barcode?.toLowerCase().includes(normalized) ||
        product.qrCode?.toLowerCase().includes(normalized) ||
        product.category.toLowerCase().includes(normalized);
      return matchesCounter && matchesQuery;
    });
  }, [activeCounterId, products, query]);

  const lowStock = rows.filter((product) => product.stock <= product.lowStockThreshold).length;
  const serialTracked = rows.filter((product) => product.trackingModes.includes("serial")).length;
  const expiryTracked = rows.filter((product) => product.trackingModes.includes("expiry")).length;
  const inventoryValue = rows.reduce((sum, product) => sum + product.stock * product.cost, 0);
  const retailValue = rows.reduce((sum, product) => sum + product.stock * product.price, 0);
  const cameraScanEnabled = enabledModules.includes("camera_scan");
  const hardwareScanEnabled = enabledModules.includes("hardware_scan");

  useEffect(() => {
    barcodeInputRef.current?.focus();
  }, []);

  const toggleTrackingMode = (mode: TrackingMode) => {
    setForm((current) => {
      const hasMode = current.trackingModes.includes(mode);
      const nextModes = hasMode
        ? current.trackingModes.filter((item) => item !== mode)
        : [...current.trackingModes.filter((item) => item !== "simple"), mode];

      return {
        ...current,
        trackingModes: nextModes.length ? nextModes : ["simple"]
      };
    });
  };

  const submitProduct = async () => {
    const name = form.name.trim();
    const sku = form.sku.trim();
    const barcode = normalizeScannedCode(form.barcode);
    const price = Number(form.price);
    const cost = Number(form.cost || 0);
    const stock = Number(form.stock || 0);
    const lowStockThreshold = Number(form.lowStockThreshold || 0);
    if (!name || !sku || Number.isNaN(price) || price < 0 || Number.isNaN(cost) || cost < 0) {
      setFormNote("Product name, SKU, price, and cost are required.");
      return;
    }
    const normalizedSku = sku.toLowerCase();
    const barcodeCandidates = scannedCodeCandidates(barcode);
    const duplicate = products.find(
      (product) =>
        product.sku.toLowerCase() === normalizedSku ||
        (barcodeCandidates.length > 0 && scannedCodeMatches(product.barcode, barcodeCandidates))
    );
    if (duplicate) {
      setFormNote(`This SKU or barcode already exists on ${duplicate.name}.`);
      return;
    }

    const product = createProduct({
      name,
      sku,
      barcode,
      counterId: form.counterId || defaultCounterId,
      category: form.category || "General",
      price,
      cost,
      stock: Number.isNaN(stock) ? 0 : stock,
      lowStockThreshold: Number.isNaN(lowStockThreshold) ? 0 : lowStockThreshold,
      trackingModes: form.trackingModes
    });
    const syncResult = await saveProductToSupabase(product);
    setForm(emptyProductForm(product.counterId));
    window.requestAnimationFrame(() => barcodeInputRef.current?.focus());
    setFormNote(
      syncResult.error
        ? `${product.name} created offline. Supabase sync failed: ${syncResult.error}`
        : `${product.name} created${syncResult.skippedReason ? " offline" : " and synced"} with ${product.stock} stock.`
    );
  };

  const handleProductBarcodeScan = useCallback((code: string) => {
    const scannedCode = normalizeScannedCode(code);
    if (!scannedCode) {
      return;
    }

    const candidates = scannedCodeCandidates(scannedCode);
    const existingProduct = products.find(
      (product) =>
        scannedCodeMatches(product.barcode, candidates) ||
        scannedCodeMatches(product.qrCode, candidates) ||
        scannedCodeMatches(product.sku, candidates)
    );

    setForm((current) => ({
      ...current,
      barcode: scannedCode,
      sku: current.sku.trim() ? current.sku : scannedCode
    }));
    setFormNote(
      existingProduct
        ? `Scanned code already exists on ${existingProduct.name}.`
        : "Barcode scanned. Add product details."
    );
    void playScanSound(existingProduct ? "error" : "success");
    setScannerOpen(false);
    window.requestAnimationFrame(() => nameInputRef.current?.focus());
  }, [products]);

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
          <span>Serial</span>
          <strong>{serialTracked}</strong>
        </div>
        <div>
          <Layers3 size={20} />
          <span>Expiry</span>
          <strong>{expiryTracked}</strong>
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
          <Plus size={20} />
          <strong>Create product</strong>
        </header>
        <div className="product-form-grid">
          <input
            ref={nameInputRef}
            value={form.name}
            onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
            placeholder="Product name"
          />
          <input
            value={form.sku}
            onChange={(event) => setForm((current) => ({ ...current, sku: event.target.value }))}
            placeholder="SKU / item code"
          />
          <label className="product-scan-field">
            <input
              ref={barcodeInputRef}
              value={form.barcode}
              onChange={(event) => setForm((current) => ({ ...current, barcode: event.target.value }))}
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
            value={form.cost}
            onChange={(event) => setForm((current) => ({ ...current, cost: event.target.value }))}
            placeholder="Unit cost"
          />
          <input
            inputMode="numeric"
            value={form.price}
            onChange={(event) => setForm((current) => ({ ...current, price: event.target.value }))}
            placeholder="Selling price"
          />
          <input
            inputMode="numeric"
            value={form.stock}
            onChange={(event) => setForm((current) => ({ ...current, stock: event.target.value }))}
            placeholder="Opening stock"
          />
          <input
            inputMode="numeric"
            value={form.lowStockThreshold}
            onChange={(event) => setForm((current) => ({ ...current, lowStockThreshold: event.target.value }))}
            placeholder="Low stock alert"
          />
        </div>
        <div className="tracking-picker">
          {trackingOptions.map((mode) => (
            <button
              key={mode}
              className={form.trackingModes.includes(mode) ? "active" : ""}
              type="button"
              onClick={() => toggleTrackingMode(mode)}
            >
              {mode}
            </button>
          ))}
        </div>
        <button className="admin-primary" type="button" onClick={() => void submitProduct()}>
          <Plus size={18} />
          Add product
        </button>
        {formNote && <p className="admin-provision-note">{formNote}</p>}
      </article>

      {enabledModules.includes("counters") && <CounterManager />}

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
              <th>Tracking</th>
              <th>Stock</th>
              <th>Cost</th>
              <th>Price</th>
              <th>Margin</th>
              <th>Stock value</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((product) => (
              <tr key={product.id}>
                <td>
                  <strong>{product.name}</strong>
                  <span>{product.category}</span>
                </td>
                <td>
                  <strong>{product.sku}</strong>
                  <span>{product.barcode ?? product.qrCode ?? "No code"}</span>
                </td>
                <td>
                  <div className="tracking-row">
                    {product.trackingModes.map((mode) => (
                      <span key={mode}>{mode}</span>
                    ))}
                  </div>
                </td>
                <td className={product.stock <= product.lowStockThreshold ? "table-low" : ""}>
                  {product.stock}
                </td>
                <td>{formatMoney(product.cost)}</td>
                <td>{formatMoney(product.price)}</td>
                <td>
                  <strong>{formatMoney(product.price - product.cost)}</strong>
                  <span>{product.price > 0 ? `${Math.round(((product.price - product.cost) / product.price) * 100)}%` : "0%"}</span>
                </td>
                <td>{formatMoney(product.stock * product.cost)}</td>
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
