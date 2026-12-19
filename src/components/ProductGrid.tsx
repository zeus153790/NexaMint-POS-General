import { useMemo, useState, type CSSProperties } from "react";
import { Camera, Plus, Search, SlidersHorizontal, Tag } from "lucide-react";
import { usePOSStore } from "../stores/posStore";
import type { Product } from "../types/pos";
import { formatMoney } from "../utils/currency";
import { normalizeScannedCode } from "../utils/scanner";
import { useT } from "../i18n/language";

interface ProductGridProps {
  onScan: (code: string) => void;
}

function ProductTile({ product }: { product: Product }) {
  const t = useT();
  const addProductToCart = usePOSStore((state) => state.addProductToCart);
  const outOfStock = product.stock <= 0;
  const initials = product.name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();

  return (
    <article className="product-tile">
      <button
        className="product-main"
        type="button"
        onClick={() => addProductToCart(product)}
        disabled={outOfStock}
        style={{ "--tile-accent": product.color } as CSSProperties}
      >
        <span className="product-card-top">
          <span className="product-swatch" />
          <span className={product.stock <= product.lowStockThreshold ? "stock-badge low" : "stock-badge"}>
            {outOfStock ? t("sell.out") : product.stock}
          </span>
        </span>
        <span className="product-visual" aria-hidden="true">
          {initials || "NM"}
        </span>
        <span className="product-name">{product.name}</span>
        {product.nameMm && <span className="product-native-name">{product.nameMm}</span>}
        <span className="product-meta">{product.sku}</span>
        <strong>{formatMoney(product.price)}</strong>
        <span className={product.stock <= product.lowStockThreshold ? "stock low" : "stock"}>
          {outOfStock ? t("sell.outOfStock") : t("sell.stockLeft", { count: product.stock, unit: product.unitLabel ?? "pcs" })}
        </span>
        <span className="product-add-cta">
          <Plus size={15} />
          {t("sell.add")}
        </span>
      </button>
    </article>
  );
}

export function ProductGrid({ onScan }: ProductGridProps) {
  const t = useT();
  const [manualName, setManualName] = useState("");
  const [manualPrice, setManualPrice] = useState("");
  const [code, setCode] = useState("");
  const products = usePOSStore((state) => state.products);
  const counters = usePOSStore((state) => state.counters);
  const activeCounterId = usePOSStore((state) => state.activeCounterId);
  const setActiveCounter = usePOSStore((state) => state.setActiveCounter);
  const search = usePOSStore((state) => state.search);
  const setSearch = usePOSStore((state) => state.setSearch);
  const addManualItem = usePOSStore((state) => state.addManualItem);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const activeCounter = activeCounterId === "all" ? counters[0]?.id ?? "general" : activeCounterId;

  const filteredProducts = useMemo(() => {
    const normalized = search.trim().toLowerCase();
    return products.filter((product) => {
      const matchesCounter = activeCounterId === "all" || product.counterId === activeCounterId;
      const matchesSearch =
        !normalized ||
        product.name.toLowerCase().includes(normalized) ||
        product.nameMm?.toLowerCase().includes(normalized) ||
        product.sku.toLowerCase().includes(normalized) ||
        product.barcode?.toLowerCase().includes(normalized) ||
        product.qrCode?.toLowerCase().includes(normalized);
      return matchesCounter && matchesSearch;
    });
  }, [activeCounterId, products, search]);

  const submitManualItem = () => {
    const price = Number(manualPrice);
    if (!manualName.trim() || Number.isNaN(price) || price <= 0) {
      return;
    }

    addManualItem(manualName.trim(), price, activeCounter);
    setManualName("");
    setManualPrice("");
  };

  const submitCode = () => {
    const scannedCode = normalizeScannedCode(code);
    if (!scannedCode) {
      return;
    }
    onScan(scannedCode);
    setCode("");
  };

  return (
    <div className="product-grid-shell">
      <div className="terminal-toolbar">
        <label className="search-field">
          <Search size={18} />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t("sell.searchPlaceholder")}
          />
        </label>

        {enabledModules.includes("hardware_scan") && (
          <label className="code-field">
            <Camera size={18} />
            <input
              value={code}
              onChange={(event) => setCode(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.defaultPrevented) {
                  submitCode();
                }
              }}
              placeholder={t("sell.scanOrTypeCode")}
            />
            <button type="button" onClick={submitCode}>
              {t("sell.add")}
            </button>
          </label>
        )}
      </div>

      {enabledModules.includes("counters") && (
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
              style={{ "--counter-color": counter.accent } as React.CSSProperties}
            >
              {counter.name}
            </button>
          ))}
        </div>
      )}

      {enabledModules.includes("manual_sales") && (
        <section className="manual-sale">
          <div>
            <SlidersHorizontal size={18} />
            <strong>{t("sell.manualItem")}</strong>
          </div>
          <input value={manualName} onChange={(event) => setManualName(event.target.value)} placeholder={t("sell.itemName")} />
          <input
            value={manualPrice}
            onChange={(event) => setManualPrice(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                submitManualItem();
              }
            }}
            inputMode="numeric"
            placeholder={t("sell.price")}
          />
          <button type="button" onClick={submitManualItem}>
            <Plus size={18} />
            {t("sell.add")}
          </button>
        </section>
      )}

      <div className="product-count">
        <Tag size={16} />
        {t("sell.productCount", { count: filteredProducts.length })}
      </div>

      <div className="product-grid">
        {filteredProducts.map((product) => (
          <ProductTile key={product.id} product={product} />
        ))}
      </div>
    </div>
  );
}
