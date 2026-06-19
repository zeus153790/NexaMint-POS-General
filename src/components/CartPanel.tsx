import { Minus, Plus, ReceiptText, Trash2 } from "lucide-react";
import { usePOSStore } from "../stores/posStore";
import type { CartTotals } from "../types/pos";
import { formatMoney } from "../utils/currency";

interface CartPanelProps {
  totals: CartTotals;
}

export function CartPanel({ totals }: CartPanelProps) {
  const cart = usePOSStore((state) => state.cart);
  const updateQuantity = usePOSStore((state) => state.updateQuantity);
  const removeLine = usePOSStore((state) => state.removeLine);
  const clearCart = usePOSStore((state) => state.clearCart);
  const discount = usePOSStore((state) => state.discount);
  const setDiscount = usePOSStore((state) => state.setDiscount);

  return (
    <section className="cart-panel">
      <header>
        <div>
          <ReceiptText size={20} />
          <strong>Current Sale</strong>
        </div>
        <button type="button" onClick={clearCart} disabled={cart.length === 0} title="Clear cart">
          <Trash2 size={17} />
        </button>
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
        Discount
        <input
          inputMode="numeric"
          value={discount || ""}
          onChange={(event) => setDiscount(Number(event.target.value) || 0)}
          placeholder="0"
        />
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
        <div className="grand-total">
          <span>Total</span>
          <strong>{formatMoney(totals.total)}</strong>
        </div>
      </footer>
    </section>
  );
}
