import { useEffect, useState } from "react";
import { PackagePlus, Plus, Tag, X } from "lucide-react";
import { useT } from "../i18n/language";
import { isSupabaseUuid } from "../services/catalogService";
import { queueCatalogOperation } from "../services/offlineQueue";
import { createTerminalQuickProduct } from "../services/quickAddService";
import { isSupabaseConfigured } from "../services/supabase";
import { syncQueuedCatalogOperations } from "../services/syncService";
import { getCashierTerminalSession } from "../services/terminalSession";
import { usePOSStore } from "../stores/posStore";
import type { Product } from "../types/pos";
import { formatMoney } from "../utils/currency";
import { resolveUnitPrice } from "../utils/pricing";
import { SheetHandle, useSheetDetent } from "./motion";

/**
 * Price-check sheet (Batch C): big price + stock for a tapped/scanned
 * product. Nothing enters the cart until the explicit Add button, whose
 * label names the effect.
 */
export function PriceCheckSheet({
  product,
  onClose,
  onAdd
}: {
  product: Product;
  onClose: () => void;
  onAdd: (product: Product) => void;
}) {
  const t = useT();
  const sheet = useSheetDetent();
  const priceTier = usePOSStore((state) => state.priceTier);
  const price = resolveUnitPrice({ product, tier: priceTier });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <section
        className={`reprint-confirm-modal sell-sheet bottom-sheet shared-sheet ${sheet.sheetClass}`}
        role="dialog"
        aria-modal="true"
        aria-label={t("sell.priceCheckTitle")}
        onClick={(event) => event.stopPropagation()}
      >
        <SheetHandle handleProps={sheet.handleProps} />
        <header>
          <div>
            <strong>{t("sell.priceCheckTitle")}</strong>
            <span>{product.name}{product.nameMm ? ` · ${product.nameMm}` : ""}</span>
          </div>
          <button type="button" onClick={onClose} aria-label={t("common.cancel")}>
            <X size={18} />
          </button>
        </header>
        <p className="price-check-price">{formatMoney(price)}</p>
        <dl className="reprint-confirm-details">
          <div>
            <dt>SKU</dt>
            <dd>{product.sku}</dd>
          </div>
          <div>
            <dt>{t("sell.stockLeft", { count: product.stock, unit: product.unitLabel ?? "pcs" })}</dt>
            <dd>{product.stock > 0 ? product.stock : t("sell.outOfStock")}</dd>
          </div>
        </dl>
        <footer>
          <button type="button" className="reprint-confirm-cancel" onClick={onClose} autoFocus>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="reprint-confirm-action"
            disabled={product.stock <= 0}
            onClick={() => onAdd(product)}
          >
            <Plus size={17} />
            <span>{t("sell.priceCheckAdd", { name: product.name, amount: formatMoney(price) })}</span>
          </button>
        </footer>
      </section>
    </div>
  );
}

/**
 * Unknown-barcode sheet (Batch C): the scan miss is no longer a dead
 * end. Quick-add creates a minimal catalog product (name, price, shelf
 * stock, barcode = scanned code) — owner direct, manager terminal
 * direct, plain cashier with a manager PIN — then adds 1 to the cart.
 * The confirm button names that effect.
 */
export function UnknownBarcodeSheet({
  code,
  onClose,
  onCreated
}: {
  code: string;
  onClose: () => void;
  onCreated: (product: Product) => void;
}) {
  const t = useT();
  const sheet = useSheetDetent();
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  const [stock, setStock] = useState("1");
  const [managerPin, setManagerPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const counters = usePOSStore((state) => state.counters);
  const activeCounterId = usePOSStore((state) => state.activeCounterId);
  const createProduct = usePOSStore((state) => state.createProduct);
  const forceOffline = usePOSStore((state) => state.forceOffline);

  const storeId = clients.find((client) => client.id === activeClientId)?.storeId;
  const terminalSession = getCashierTerminalSession(storeId);
  const needsManagerPin = Boolean(
    sessionRole === "client" &&
      isSupabaseConfigured &&
      storeId &&
      isSupabaseUuid(storeId) &&
      terminalSession &&
      terminalSession.cashierRole !== "manager"
  );
  const priceValue = Number(price);
  const stockValue = Number(stock);
  const valid =
    Boolean(name.trim()) &&
    Number.isFinite(priceValue) &&
    priceValue > 0 &&
    Number.isFinite(stockValue) &&
    stockValue >= 0 &&
    (!needsManagerPin || Boolean(managerPin.trim()));

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    const productId = crypto.randomUUID();
    const counterId = activeCounterId === "all" ? counters[0]?.id ?? "general" : activeCounterId;
    try {
      if (sessionRole === "client" && isSupabaseConfigured && storeId && isSupabaseUuid(storeId)) {
        // Terminal path: server first (manager PIN verified there), so a
        // rejected quick-add never leaves a ghost local product.
        if (!terminalSession?.token) {
          setError(t("sell.quickAddUnavailable"));
          return;
        }
        const result = await createTerminalQuickProduct({
          storeId,
          terminalToken: terminalSession.token,
          managerPin: managerPin.trim(),
          productId,
          name: name.trim(),
          barcode: code,
          price: priceValue,
          stock: stockValue
        });
        if (!result.productId) {
          setError(
            result.errorKind === "unavailable"
              ? t("sell.quickAddUnavailable")
              : t("sell.quickAddFailed", { message: result.error ?? "" })
          );
          return;
        }
      }
      const product = createProduct({
        id: productId,
        name: name.trim(),
        sku: code,
        barcode: code,
        counterId,
        category: "General",
        price: priceValue,
        cost: 0,
        stock: stockValue,
        lowStockThreshold: 0,
        trackingModes: ["simple"]
      });
      if (sessionRole === "shop_owner" && isSupabaseConfigured && product.storeId && isSupabaseUuid(product.storeId)) {
        // Owner path: same queued catalog create as Products, so it
        // syncs (or retries) exactly like a normal product create.
        await queueCatalogOperation({
          localId: `product:${product.id}`,
          storeId: product.storeId,
          operation: "product_create",
          payload: product,
          createdAt: new Date().toISOString(),
          syncStatus: "queued"
        });
        if (!forceOffline && navigator.onLine) {
          void syncQueuedCatalogOperations(product.storeId).catch(() => undefined);
        }
      }
      onCreated(product);
    } catch (caught) {
      setError(
        t("sell.quickAddFailed", {
          message: caught instanceof Error ? caught.message : ""
        })
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <section
        className={`reprint-confirm-modal sell-sheet bottom-sheet shared-sheet ${sheet.sheetClass}`}
        role="dialog"
        aria-modal="true"
        aria-label={t("sell.unknownBarcodeTitle")}
        onClick={(event) => event.stopPropagation()}
      >
        <SheetHandle handleProps={sheet.handleProps} />
        <header>
          <div>
            <strong>{t("sell.unknownBarcodeTitle")}</strong>
            <span>{t("sell.unknownBarcodeBody", { code })}</span>
          </div>
          <button type="button" onClick={onClose} aria-label={t("common.cancel")}>
            <X size={18} />
          </button>
        </header>
        <div className="sell-sheet-fields">
          <label>
            <span>{t("sell.quickAddName")}</span>
            <input value={name} onChange={(event) => setName(event.target.value)} autoFocus />
          </label>
          <label>
            <span>{t("sell.quickAddPrice")}</span>
            <input
              value={price}
              onChange={(event) => setPrice(event.target.value)}
              inputMode="numeric"
            />
          </label>
          <label>
            <span>{t("sell.quickAddStock")}</span>
            <input
              value={stock}
              onChange={(event) => setStock(event.target.value)}
              inputMode="numeric"
            />
          </label>
          {needsManagerPin && (
            <label>
              <span>{t("sell.quickAddManagerPin")}</span>
              <input
                key={error || "pin"} className={error ? "pin-shake" : undefined} value={managerPin}
                onChange={(event) => setManagerPin(event.target.value)}
                type="password"
                inputMode="numeric"
                autoComplete="off"
              />
            </label>
          )}
        </div>
        {error && (
          <small className="discount-approval-error" role="alert">{error}</small>
        )}
        <footer>
          <button type="button" className="reprint-confirm-cancel" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="reprint-confirm-action"
            disabled={!valid || busy}
            onClick={() => void submit()}
          >
            <PackagePlus size={17} />
            <span>
              {name.trim() && priceValue > 0
                ? t("sell.quickAddConfirm", { name: name.trim(), amount: formatMoney(priceValue) })
                : t("sell.unknownBarcodeTitle")}
            </span>
          </button>
        </footer>
        <p className="sell-sheet-note">
          <Tag size={14} /> {code}
        </p>
      </section>
    </div>
  );
}
