import { useEffect, useMemo, useState } from "react";
import { Minus, Plus, Printer, ReceiptText, Save, ShieldCheck, Trash2 } from "lucide-react";
import { isSupabaseUuid } from "../services/catalogService";
import { isSupabaseConfigured } from "../services/supabase";
import { getCashierTerminalSession } from "../services/terminalSession";
import { getLastReceipt, type LastReceipt } from "../services/lastReceipt";
import { printReceipt } from "../services/receiptPrinter";
import { usePOSStore } from "../stores/posStore";
import type { CartTotals } from "../types/pos";
import { formatMoney } from "../utils/currency";
import { useT } from "../i18n/language";

interface CartPanelProps {
  totals: CartTotals;
  onHoldOrder?: () => void;
}

export function CartPanel({ totals, onHoldOrder }: CartPanelProps) {
  const t = useT();
  const cart = usePOSStore((state) => state.cart);
  const updateQuantity = usePOSStore((state) => state.updateQuantity);
  const removeLine = usePOSStore((state) => state.removeLine);
  const clearCart = usePOSStore((state) => state.clearCart);
  const discount = usePOSStore((state) => state.discount);
  const activeOrderId = usePOSStore((state) => state.activeOrderId);
  const setDiscount = usePOSStore((state) => state.setDiscount);
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const activeClient = useMemo(
    () => clients.find((client) => client.id === activeClientId),
    [activeClientId, clients]
  );
  const cashierSession = getCashierTerminalSession(activeClient?.storeId);
  const isManagedCashier = Boolean(
    sessionRole === "client" &&
      isSupabaseConfigured &&
      activeClient?.storeId &&
      isSupabaseUuid(activeClient.storeId) &&
      cashierSession
  );
  const canApplyDiscount = !isManagedCashier || cashierSession?.cashierRole === "manager";
  // Reprint recovery: the last completed sale's receipt stays on this
  // terminal (printer jam after checkout used to be a dead end).
  const receiptStoreId = activeClient?.storeId ?? activeClientId;
  const [lastReceipt, setLastReceipt] = useState<LastReceipt | null>(() => getLastReceipt(receiptStoreId));
  const [reprintError, setReprintError] = useState("");
  useEffect(() => {
    const refresh = () => setLastReceipt(getLastReceipt(receiptStoreId));
    refresh();
    window.addEventListener("nexamint:last-receipt-changed", refresh);
    return () => window.removeEventListener("nexamint:last-receipt-changed", refresh);
  }, [receiptStoreId]);
  const reprintLast = async () => {
    if (!lastReceipt) return;
    setReprintError("");
    try {
      await printReceipt(lastReceipt.transaction, lastReceipt.printerSettings, { reprint: true });
    } catch (error) {
      setReprintError(
        t("sync.reprintFailed", { message: error instanceof Error ? error.message : t("pay.printFailed") })
      );
    }
  };

  useEffect(() => {
    if (!canApplyDiscount && discount > 0) {
      setDiscount(0);
    }
  }, [canApplyDiscount, discount, setDiscount]);

  return (
    <section className="cart-panel">
      <header>
        <div>
          <ReceiptText size={20} />
          <strong>{activeOrderId ? t("cart.openOrder") : t("cart.currentSale")}</strong>
        </div>
        <button type="button" onClick={clearCart} disabled={cart.length === 0} title={`${t("cart.clearCart")} (F8)`} aria-label={t("cart.clearCart")}>
          <Trash2 size={17} />
        </button>
        {onHoldOrder && enabledModules.includes("open_orders") && (
          <button className="hold-order-button" type="button" onClick={onHoldOrder} disabled={cart.length === 0} title={`${t("cart.holdOrderTitle")} (F4)`}>
            <Save size={17} />
            <span>{t("cart.holdOrder")}</span>
            <kbd aria-hidden="true">F4</kbd>
          </button>
        )}
      </header>

      <div className="cart-lines">
        {cart.length === 0 && <p className="empty-state">{t("cart.empty")}</p>}
        {cart.map((item) => (
          <article key={item.lineId} className="cart-line">
            <div className="line-copy">
              <strong>{item.productName}</strong>
              <span>
                {item.variantLabel ?? item.sku}
                {item.batchNumber ? ` · ${item.batchNumber}` : ""}
                {item.serialNumber ? ` · ${item.serialNumber}` : ""}
                {activeOrderId && item.roundNumber ? ` · ${t("cart.round", { round: item.roundNumber })}` : ""}
              </span>
            </div>
            <div className="qty-stepper">
              <button type="button" onClick={() => updateQuantity(item.lineId, item.quantity - 1)}>
                <Minus size={14} />
              </button>
              <span>{item.quantity}</span>
              <button type="button" onClick={() => updateQuantity(item.lineId, item.quantity + 1)}>
                <Plus size={14} />
              </button>
            </div>
            <strong>{formatMoney(item.unitPrice * item.quantity)}</strong>
            <button className="line-remove" type="button" onClick={() => removeLine(item.lineId)} title={t("cart.removeLine")} aria-label={t("cart.removeLine")}>
              <Trash2 size={15} />
            </button>
          </article>
        ))}
      </div>

      <label className="discount-field">
        <span>
          {t("cart.discount")}
          {!canApplyDiscount && <ShieldCheck size={15} aria-label={t("cart.managerApprovalRequired")} />}
        </span>
        <input
          inputMode="numeric"
          value={discount || ""}
          onChange={(event) => setDiscount(Number(event.target.value) || 0)}
          placeholder="0"
          disabled={!canApplyDiscount}
        />
        {!canApplyDiscount && <small>{t("cart.managerPinForDiscount")}</small>}
      </label>

      <footer className="cart-totals">
        <div>
          <span>{t("cart.subtotal")}</span>
          <strong>{formatMoney(totals.subtotal)}</strong>
        </div>
        <div>
          <span>{t("cart.discount")}</span>
          <strong>-{formatMoney(totals.discount)}</strong>
        </div>
        <div>
          <span>{t("cart.tax")}</span>
          <strong>{formatMoney(totals.tax)}</strong>
        </div>
        {totals.roundingAdjustment !== 0 && (
          <div>
            <span>{t("cart.rounding")}</span>
            <strong>
              {totals.roundingAdjustment > 0 ? "+" : ""}
              {totals.roundingAdjustment.toFixed(2)}
            </strong>
          </div>
        )}
        <div className="grand-total">
          <span>{t("cart.total")}</span>
          <strong>{formatMoney(totals.total)}</strong>
        </div>
        {lastReceipt && (
          <button className="reprint-last-button" type="button" onClick={() => void reprintLast()}>
            <Printer size={16} />
            <span>{t("cart.reprintLast")} · {lastReceipt.transaction.transactionNumber}</span>
          </button>
        )}
        {reprintError && <p className="reprint-error" role="alert">{reprintError}</p>}
      </footer>
    </section>
  );
}
