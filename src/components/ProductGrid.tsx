import { memo, useDeferredValue, useEffect, useMemo, useState, type CSSProperties } from "react";
import { Camera, Plus, Search, SlidersHorizontal, Tag } from "lucide-react";
import { usePOSStore } from "../stores/posStore";
import type { Product } from "../types/pos";
import { formatMoney, yangonBusinessDate } from "../utils/currency";
import { DEFAULT_EXPIRY_ALERT_DAYS, expirySummary } from "../utils/expiry";
import { getCashierTerminalSession } from "../services/terminalSession";
import {
  hasMoreProducts,
  nextProductGridLimit,
  PRODUCT_GRID_PAGE_SIZE,
  visibleProducts
} from "../utils/productGridWindow";
import { normalizeScannedCode } from "../utils/scanner";
import { firstAddableMatch, rankProductMatches } from "../utils/productSearch";
import {
  frequentStripProducts,
  loadFrequentCounts,
  type FrequentCounts
} from "../utils/frequentProducts";
import { useT } from "../i18n/language";
import { hasPack, resolveUnitPrice } from "../utils/pricing";

interface ProductGridProps {
  onScan: (code: string) => void;
  /** Camera scan sits beside search (proximity): one row, one decision. */
  onOpenScanner?: () => void;
}


/** Add with expiry guard: expired-only stock blocks, or manager override. */
function useAddWithExpiryGuard() {
  const t = useT();
  const addProductToCart = usePOSStore((state) => state.addProductToCart);
  const approveExpiredSale = usePOSStore((state) => state.approveExpiredSale);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  return (product: Product) => {
    const summary = expirySummary(product, yangonBusinessDate(), product.expiryAlertDays ?? DEFAULT_EXPIRY_ALERT_DAYS);
    if (summary.expiredOnly) {
      const storeId = clients.find((client) => client.id === activeClientId)?.storeId;
      const isManager = sessionRole === "shop_owner" ||
        getCashierTerminalSession(storeId)?.cashierRole === "manager";
      if (product.expiredSalePolicy === "manager_override" && isManager &&
          window.confirm(t("expiry.overrideConfirm", { name: product.name }))) {
        approveExpiredSale(product.id);
        addProductToCart(product);
        return;
      }
      window.alert(t("expiry.blockedToast", { name: product.name }));
      return;
    }
    addProductToCart(product);
  };
}

const ProductTile = memo(function ProductTile({ product, isFirstMatch = false, businessDate }: { product: Product; isFirstMatch?: boolean; businessDate: string }) {
  const t = useT();
  const addWithGuard = useAddWithExpiryGuard();
  const addProductToCart = usePOSStore((state) => state.addProductToCart);
  const addPackToCart = usePOSStore((state) => state.addPackToCart);
  const priceTier = usePOSStore((state) => state.priceTier);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const [pickerOpen, setPickerOpen] = useState(false);
  const variants = enabledModules.includes("variants")
    ? (product.variants ?? []).filter((variant) => variant.isActive !== false)
    : [];
  const displayPrice = resolveUnitPrice({ product, tier: priceTier });
  const outOfStock = product.stock <= 0;
  const expiry = expirySummary(product, businessDate, product.expiryAlertDays ?? DEFAULT_EXPIRY_ALERT_DAYS);
  const initials = product.name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();

  return (
    <article className={isFirstMatch ? "product-tile first-match" : "product-tile"}>
      <button
        className="product-main"
        type="button"
        onClick={() => (variants.length ? setPickerOpen((open) => !open) : addWithGuard(product))}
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
        <strong>{formatMoney(displayPrice)}</strong>
        <span className={product.stock <= product.lowStockThreshold ? "stock low" : "stock"}>
          {outOfStock ? t("sell.outOfStock") : t("sell.stockLeft", { count: product.stock, unit: product.unitLabel ?? "pcs" })}
        </span>
        {expiry.expiredOnly ? (
          <span className="expiry-badge expired">{t("expiry.expiredBadge")}</span>
        ) : expiry.nearExpiryQty > 0 && expiry.fefoLot?.expiryDate ? (
          <span className="expiry-badge near">{t("expiry.nearBadge", { date: expiry.fefoLot.expiryDate })}</span>
        ) : null}
        <span className="product-add-cta">
          <Plus size={15} />
          {variants.length ? t("trade.chooseVariant") : t("sell.add")}
        </span>
      </button>
      {pickerOpen && variants.length > 0 && (
        <div className="variant-picker">
          {variants.map((variant) => (
            <button
              key={variant.id}
              type="button"
              disabled={variant.stock <= 0}
              onClick={() => addProductToCart(product, variant)}
            >
              <span>{variant.label} · {variant.sku}</span>
              <strong>{formatMoney(resolveUnitPrice({ product, variant, tier: priceTier }))}</strong>
              <small>{variant.stock}</small>
            </button>
          ))}
        </div>
      )}
      {hasPack(product) && enabledModules.includes("wholesale") && (
        <button
          className="pack-add-button"
          type="button"
          disabled={product.stock < (product.packSize ?? 1)}
          onClick={() => addPackToCart(product)}
        >
          {t("trade.addPack")}: {product.packLabel ?? "Pack"} ×{product.packSize} · {formatMoney(product.packPrice ?? 0)}
        </button>
      )}
    </article>
  );
});

export function ProductGrid({ onScan, onOpenScanner }: ProductGridProps) {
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
  const addWithGuard = useAddWithExpiryGuard();
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const [frequentCounts, setFrequentCounts] = useState<FrequentCounts>(() =>
    loadFrequentCounts(activeClientId)
  );
  useEffect(() => {
    const refresh = () => setFrequentCounts(loadFrequentCounts(activeClientId));
    refresh();
    window.addEventListener("nexamint:frequent-changed", refresh);
    return () => window.removeEventListener("nexamint:frequent-changed", refresh);
  }, [activeClientId]);
  const activeCounter = activeCounterId === "all" ? counters[0]?.id ?? "general" : activeCounterId;

  // Render cap: only the first page of tiles becomes DOM nodes so a
  // multi-thousand-SKU catalog stays smooth on low-end tablets. Filtering is
  // unchanged; "Show more" reveals another page of the same filtered list.
  const [visibleLimit, setVisibleLimit] = useState(PRODUCT_GRID_PAGE_SIZE);

  useEffect(() => {
    setVisibleLimit(PRODUCT_GRID_PAGE_SIZE);
  }, [activeCounterId, search]);

  // Typing stays responsive on large catalogs: the input updates instantly,
  // filtering follows as a deferred (interruptible) render.
  const deferredSearch = useDeferredValue(search);
  const businessDate = yangonBusinessDate();
  const filteredProducts = useMemo(() => {
    const counterProducts = products.filter(
      (product) => activeCounterId === "all" || product.counterId === activeCounterId
    );
    return rankProductMatches(counterProducts, deferredSearch);
  }, [activeCounterId, products, deferredSearch]);
  const enterMatch = useMemo(
    () => firstAddableMatch(filteredProducts, deferredSearch, businessDate),
    [filteredProducts, deferredSearch, businessDate]
  );
  const frequentProducts = useMemo(
    () =>
      search.trim()
        ? []
        : frequentStripProducts(
            products.filter(
              (product) => activeCounterId === "all" || product.counterId === activeCounterId
            ),
            frequentCounts
          ),
    [activeCounterId, frequentCounts, products, search]
  );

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
            onKeyDown={(event) => {
              if (event.key === "Enter" && enterMatch) {
                event.preventDefault();
                addWithGuard(enterMatch);
              }
            }}
            placeholder={t("sell.searchPlaceholder")}
          />
          <kbd className="search-shortcut-hint" aria-hidden="true">
            F2
          </kbd>
        </label>

        {onOpenScanner && enabledModules.includes("camera_scan") && (
          <button
            className="toolbar-scan-button"
            type="button"
            onClick={onOpenScanner}
            title={t("checkout.openScanner")}
            aria-label={t("checkout.openScanner")}
          >
            <Camera size={20} />
            <span>{t("checkout.scan")}</span>
          </button>
        )}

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

      {enterMatch && (
        <p className="enter-adds-hint">{t("sell.enterAdds", { name: enterMatch.name })}</p>
      )}

      {frequentProducts.length > 0 && (
        <section className="frequent-strip" aria-label={t("sell.frequent")}>
          <strong>{t("sell.frequent")}</strong>
          <div className="frequent-chips">
            {frequentProducts.map((product) => (
              <button key={product.id} type="button" onClick={() => addWithGuard(product)}>
                <span>{product.name}</span>
                <strong>{formatMoney(product.price)}</strong>
              </button>
            ))}
          </div>
        </section>
      )}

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
        <details className="manual-sale manual-sale-collapsed">
          <summary>
            <SlidersHorizontal size={16} />
            <strong>{t("sell.manualItem")}</strong>
          </summary>
          <div className="manual-sale-fields">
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
          </div>
        </details>
      )}

      <div className="product-count">
        <Tag size={16} />
        {hasMoreProducts(filteredProducts.length, visibleLimit)
          ? t("sell.showingProducts", { shown: visibleLimit, count: filteredProducts.length })
          : t("sell.productCount", { count: filteredProducts.length })}
      </div>

      <p className="shortcut-hints" aria-label={t("shortcuts.label")}>
        <span>
          <kbd>F2</kbd> {t("shortcuts.or")} <kbd>/</kbd> {t("shortcuts.search")}
        </span>
        <span>
          <kbd>F9</kbd> {t("checkout.pay")}
        </span>
        <span>
          <kbd>F4</kbd> {t("cart.holdOrder")}
        </span>
        <span>
          <kbd>+</kbd>
          <kbd>-</kbd> {t("shortcuts.lastItemQty")}
        </span>
        <span>
          <kbd>F8</kbd> {t("cart.clearCart")}
        </span>
        <span>
          <kbd>Esc</kbd> {t("shortcuts.clearSearch")}
        </span>
      </p>

      <div className="product-grid">
        {visibleProducts(filteredProducts, visibleLimit).map((product) => (
          <ProductTile key={product.id} product={product} isFirstMatch={product.id === enterMatch?.id} businessDate={businessDate} />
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
          {t("sell.showMoreProducts", { remaining: filteredProducts.length - visibleLimit })}
        </button>
      )}
    </div>
  );
}
