import { useEffect, useMemo } from "react";
import { Minus, Plus, ReceiptText, Save, ShieldCheck, Trash2 } from "lucide-react";
import { isSupabaseUuid } from "../services/catalogService";
import { isSupabaseConfigured } from "../services/supabase";
import { getCashierTerminalSession } from "../services/terminalSession";
import { usePOSStore } from "../stores/posStore";
import type { CartTotals } from "../types/pos";
import { formatMoney } from "../utils/currency";

interface CartPanelProps {
  totals: CartTotals;
  onHoldOrder?: () => void;
}

export function CartPanel({ totals, onHoldOrder }: CartPanelProps) {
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
          <strong>{activeOrderId ? "Open order" : "Current Sale"}</strong>
        </div>
        <button type="button" onClick={clearCart} disabled={cart.length === 0} title="Clear cart (F8)">
          <Trash2 size={17} />
        </button>
        {onHoldOrder && enabledModules.includes("open_orders") && (
          <button className="hold-order-button" type="button" onClick={onHoldOrder} disabled={cart.length === 0} title="Save this order to the queue (F4)">
            <Save size={17} />
            <span>Hold order</span>
            <kbd aria-hidden="true">F4</kbd>
          </button>
        )}
      </header>

      <div className="cart-lines">
        {cart.length === 0 && <p className="empty-state">No items yet.</p>}
        {cart.map((item) => (
          <article key={item.lineId} className="cart-line">
            <div className="line-copy">
              <strong>{item.productName}</strong>
              <span>
                {item.variantLabel ?? item.sku}
                {item.batchNumber ? ` · ${item.batchNumber}` : ""}
                {item.serialNumber ? ` · ${item.serialNumber}` : ""}
                {activeOrderId && item.roundNumber ? ` · Round ${item.roundNumber}` : ""}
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
            <button className="line-remove" type="button" onClick={() => removeLine(item.lineId)} title="Remove line">
              <Trash2 size={15} />
            </button>
          </article>
        ))}
      </div>

      <label className="discount-field">
        <span>
          Discount
          {!canApplyDiscount && <ShieldCheck size={15} aria-label="Manager approval required" />}
        </span>
        <input
          inputMode="numeric"
          value={discount || ""}
          onChange={(event) => setDiscount(Number(event.target.value) || 0)}
          placeholder="0"
          disabled={!canApplyDiscount}
        />
        {!canApplyDiscount && <small>Manager PIN required for discounts.</small>}
      </label>

      <footer className="cart-totals">
        <div>
          <span>Subtotal</span>
          <strong>{formatMoney(totals.subtotal)}</strong>
        </div>
        <div>
          <span>Discount</span>
          <strong>-{formatMoney(totals.discount)}</strong>
        </div>
        <div>
          <span>Tax</span>
          <strong>{formatMoney(totals.tax)}</strong>
        </div>
        {totals.roundingAdjustment !== 0 && (
          <div>
            <span>Rounding</span>
            <strong>
              {totals.roundingAdjustment > 0 ? "+" : ""}
              {totals.roundingAdjustment.toFixed(2)}
            </strong>
          </div>
        )}
        <div className="grand-total">
          <span>Total</span>
          <strong>{formatMoney(totals.total)}</strong>
        </div>
      </footer>
    </section>
  );
}
