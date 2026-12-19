import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { Camera, Plus, Search, SlidersHorizontal, Tag } from "lucide-react";
import { usePOSStore } from "../stores/posStore";
import type { Product } from "../types/pos";
import { formatMoney } from "../utils/currency";
import {
  hasMoreProducts,
  nextProductGridLimit,
  PRODUCT_GRID_PAGE_SIZE,
  visibleProducts
} from "../utils/productGridWindow";
import { normalizeScannedCode } from "../utils/scanner";

interface ProductGridProps {
  onScan: (code: string) => void;
}

function ProductTile({ product }: { product: Product }) {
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
            {outOfStock ? "Out" : product.stock}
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
          {outOfStock ? "Out of stock" : `Stock ${product.stock} ${product.unitLabel ?? "pcs"}`}
        </span>
        <span className="product-add-cta">
          <Plus size={15} />
          Add
        </span>
      </button>
    </article>
  );
}

export function ProductGrid({ onScan }: ProductGridProps) {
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

  // Render cap: only the first page of tiles becomes DOM nodes so a
  // multi-thousand-SKU catalog stays smooth on low-end tablets. Filtering is
  // unchanged; "Show more" reveals another page of the same filtered list.
  const [visibleLimit, setVisibleLimit] = useState(PRODUCT_GRID_PAGE_SIZE);

  useEffect(() => {
    setVisibleLimit(PRODUCT_GRID_PAGE_SIZE);
  }, [activeCounterId, search]);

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
            data-cashier-search
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search name, SKU, barcode, or QR"
          />
          <kbd className="search-shortcut-hint" aria-hidden="true">
            F2
          </kbd>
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
              placeholder="Scan or type code"
            />
            <button type="button" onClick={submitCode}>
              Add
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
            All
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
            <strong>Manual item</strong>
          </div>
          <input value={manualName} onChange={(event) => setManualName(event.target.value)} placeholder="Item name" />
          <input
            value={manualPrice}
            onChange={(event) => setManualPrice(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                submitManualItem();
              }
            }}
            inputMode="numeric"
            placeholder="Price"
          />
          <button type="button" onClick={submitManualItem}>
            <Plus size={18} />
            Add
          </button>
        </section>
      )}

      <div className="product-count">
        <Tag size={16} />
        {hasMoreProducts(filteredProducts.length, visibleLimit)
          ? `Showing ${visibleLimit} of ${filteredProducts.length} products`
          : `${filteredProducts.length} products`}
      </div>

      <p className="shortcut-hints" aria-label="Keyboard shortcuts">
        <span>
          <kbd>F2</kbd> or <kbd>/</kbd> Search
        </span>
        <span>
          <kbd>F9</kbd> Pay
        </span>
        <span>
          <kbd>F4</kbd> Hold order
        </span>
        <span>
          <kbd>+</kbd>
          <kbd>-</kbd> Last item qty
        </span>
        <span>
          <kbd>F8</kbd> Clear cart
        </span>
        <span>
          <kbd>Esc</kbd> Clear search
        </span>
      </p>

      <div className="product-grid">
        {visibleProducts(filteredProducts, visibleLimit).map((product) => (
          <ProductTile key={product.id} product={product} />
        ))}
      </div>

      {hasMoreProducts(filteredProducts.length, visibleLimit) && (
        <button
          className="product-grid-more"
          type="button"
          onClick={() =>
            setVisibleLimit((limit) => nextProductGridLimit(limit, filteredProducts.length))
          }
        >
          Show more products ({filteredProducts.length - visibleLimit} remaining)
        </button>
      )}
    </div>
  );
}
