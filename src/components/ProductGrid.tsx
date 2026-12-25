import { memo, useDeferredValue, useEffect, useMemo, useState, type CSSProperties } from "react";
import { Camera, Plus, Search, SlidersHorizontal, Tag } from "lucide-react";
import { isSupabaseUuid } from "../services/catalogService";
import { isSupabaseConfigured } from "../services/supabase";
import { approveTerminalManualItem, manualApprovalCovers } from "../services/discountApprovalService";
import { manualCartTotal } from "../utils/manualItem";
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
import { SkeletonGrid, useFlipList, withSharedElement } from "./motion";

interface ProductGridProps {
  onScan: (code: string) => void;
  /** Camera scan sits beside search (proximity): one row, one decision. */
  onOpenScanner?: () => void;
  /** Price-check tap/scan: show price + stock without adding to cart. */
  onPriceCheck?: (product: Product) => void;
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

const ProductTile = memo(function ProductTile({ product, isFirstMatch = false, businessDate, onPriceCheck }: { product: Product; isFirstMatch?: boolean; businessDate: string; onPriceCheck?: (product: Product) => void }) {
  const t = useT();
  const addWithGuard = useAddWithExpiryGuard();
  const addProductToCart = usePOSStore((state) => state.addProductToCart);
  const addPackToCart = usePOSStore((state) => state.addPackToCart);
  const priceTier = usePOSStore((state) => state.priceTier);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const priceCheckMode = usePOSStore((state) => state.priceCheckMode);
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
    <article data-flip-id={product.id} className={isFirstMatch ? "product-tile first-match" : "product-tile"}>
      <button
        className="product-main"
        type="button"
        onClick={() => (priceCheckMode && onPriceCheck ? withSharedElement(() => onPriceCheck(product)) : variants.length ? setPickerOpen((open) => !open) : addWithGuard(product))}
        disabled={outOfStock && !priceCheckMode}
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
          {priceCheckMode ? t("sell.priceCheck") : variants.length ? t("trade.chooseVariant") : t("sell.add")}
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

export function ProductGrid({ onScan, onOpenScanner, onPriceCheck }: ProductGridProps) {
  const t = useT();
  const [manualName, setManualName] = useState("");
  const [manualPrice, setManualPrice] = useState("");
  const [manualPin, setManualPin] = useState("");
  const [manualBusy, setManualBusy] = useState(false);
  const [manualError, setManualError] = useState("");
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
  const clients = usePOSStore((state) => state.clients);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const cart = usePOSStore((state) => state.cart);
  const manualApproval = usePOSStore((state) => state.manualApproval);
  const setManualApproval = usePOSStore((state) => state.setManualApproval);
  const priceCheckMode = usePOSStore((state) => state.priceCheckMode);
  const setPriceCheckMode = usePOSStore((state) => state.setPriceCheckMode);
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
  const flipRef = useFlipList<HTMLDivElement>(visibleProducts(filteredProducts, visibleLimit).map((p) => p.id).join(","));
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

  const activeStoreId = clients.find((client) => client.id === activeClientId)?.storeId;
  const terminalSession = getCashierTerminalSession(activeStoreId);
  // Batch C manual-item gate: a plain cashier needs a manager PIN
  // approval covering the cart's manual total; owner/manager direct.
  const manualNeedsManager = Boolean(
    sessionRole === "client" &&
      isSupabaseConfigured &&
      activeStoreId &&
      isSupabaseUuid(activeStoreId) &&
      terminalSession &&
      terminalSession.cashierRole !== "manager"
  );
  const manualPriceValue = Number(manualPrice);
  const manualValid = Boolean(manualName.trim()) && Number.isFinite(manualPriceValue) && manualPriceValue > 0;
  const manualNewTotal = manualCartTotal(cart) + (manualValid ? manualPriceValue : 0);
  const manualCovered = manualApprovalCovers(manualApproval, manualNewTotal);

  const submitManualItem = async () => {
    if (!manualValid || manualBusy) {
      return;
    }
    if (manualNeedsManager && !manualCovered) {
      if (!activeStoreId || !terminalSession?.token || !manualPin.trim()) {
        setManualError(t("sell.manualNeedsManager"));
        return;
      }
      setManualBusy(true);
      setManualError("");
      try {
        const result = await approveTerminalManualItem(
          activeStoreId,
          terminalSession.token,
          manualPin.trim(),
          manualNewTotal
        );
        if (!result.approval) {
          setManualError(
            result.errorKind === "unavailable"
              ? t("sell.manualApprovalUnavailable")
              : t("sell.manualApprovalFailed")
          );
          return;
        }
        setManualApproval(result.approval);
        setManualPin("");
      } catch {
        setManualError(t("sell.manualApprovalFailed"));
        return;
      } finally {
        setManualBusy(false);
      }
    }
    addManualItem(manualName.trim(), manualPriceValue, activeCounter);
    setManualName("");
    setManualPrice("");
    setManualError("");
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
                if (priceCheckMode && onPriceCheck) {
                  onPriceCheck(enterMatch);
                } else {
                  addWithGuard(enterMatch);
                }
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

        <button
          className={priceCheckMode ? "price-check-toggle active" : "price-check-toggle"}
          type="button"
          aria-pressed={priceCheckMode}
          onClick={() => setPriceCheckMode(!priceCheckMode)}
          title={priceCheckMode ? t("sell.priceCheckOn") : t("sell.priceCheck")}
        >
          <Tag size={20} />
          <span>{t("sell.priceCheck")}</span>
        </button>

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

      {enterMatch && !priceCheckMode && (
        <p className="enter-adds-hint">{t("sell.enterAdds", { name: enterMatch.name })}</p>
      )}
      {priceCheckMode && (
        <p className="enter-adds-hint price-check-hint" role="status">{t("sell.priceCheckOn")}</p>
      )}

      {frequentProducts.length > 0 && (
        <section className="frequent-strip" aria-label={t("sell.frequent")}>
          <strong>{t("sell.frequent")}</strong>
          <div className="frequent-chips">
            {frequentProducts.map((product) => (
              <button key={product.id} type="button" onClick={() => (priceCheckMode && onPriceCheck ? onPriceCheck(product) : addWithGuard(product))}>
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
                void submitManualItem();
              }
            }}
            inputMode="numeric"
            placeholder={t("sell.price")}
          />
            {manualNeedsManager && !manualCovered && (
              <input
                key={manualError || "pin"}
                className={manualError ? "pin-shake" : undefined}
                value={manualPin}
                onChange={(event) => setManualPin(event.target.value)}
                inputMode="numeric"
                type="password"
                autoComplete="off"
                placeholder={t("sell.manualManagerPin")}
                aria-label={t("sell.manualManagerPin")}
              />
            )}
            <button
              type="button"
              onClick={() => void submitManualItem()}
              disabled={!manualValid || manualBusy || (manualNeedsManager && !manualCovered && !manualPin.trim())}
            >
              <Plus size={18} />
              {manualValid
                ? t("sell.manualConfirmAdd", { name: manualName.trim(), amount: formatMoney(manualPriceValue) })
                : t("sell.add")}
            </button>
          </div>
          {manualNeedsManager && manualCovered && manualApproval && (
            <small className="discount-approved">
              {t("sell.manualApprovedBy", { name: manualApproval.managerName })}
            </small>
          )}
          {manualNeedsManager && !manualCovered && !manualError && (
            <small>{t("sell.manualNeedsManager")}</small>
          )}
          {manualError && (
            <small className="discount-approval-error" role="alert">{manualError}</small>
          )}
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

      {products.length === 0 ? <SkeletonGrid /> : (
      <div className="product-grid" ref={flipRef}>
        {visibleProducts(filteredProducts, visibleLimit).map((product) => (
          <ProductTile key={product.id} product={product} isFirstMatch={product.id === enterMatch?.id} businessDate={businessDate} onPriceCheck={onPriceCheck} />
        ))}
      </div>
      )}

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
