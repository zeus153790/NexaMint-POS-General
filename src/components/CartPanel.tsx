import { useEffect, useMemo, useState } from "react";
import { BadgeDollarSign, Minus, Plus, Printer, ReceiptText, Save, ShieldCheck, Trash2 } from "lucide-react";
import { isSupabaseUuid } from "../services/catalogService";
import { isSupabaseConfigured } from "../services/supabase";
import { getCashierTerminalSession } from "../services/terminalSession";
import { getLastReceipt, type LastReceipt } from "../services/lastReceipt";
import { printReceipt } from "../services/receiptPrinter";
import { usePOSStore } from "../stores/posStore";
import type { CartTotals } from "../types/pos";
import { formatMoney, yangonBusinessDate } from "../utils/currency";
import { DEFAULT_EXPIRY_ALERT_DAYS, expirySummary } from "../utils/expiry";
import {
  discountAmountForPercent,
  formatQuantity,
  parsePercentInput,
  parseQuantityInput,
  quantityStep
} from "../utils/cartMath";
import { approveTerminalDiscount, approveTerminalManualItem, discountApprovalCovers, manualApprovalCovers } from "../services/discountApprovalService";
import { manualCartTotal } from "../utils/manualItem";
import { useT } from "../i18n/language";
import { ReprintConfirmModal } from "./ReprintConfirmModal";
import { HoldConfirmButton, ProgressButton, RollingMoney } from "./motion";

interface CartPanelProps {
  totals: CartTotals;
  onLineRemoved?: (name: string, restore: () => void) => void;
  onHoldOrder?: () => void;
  /** Pay sits beside the grand total (proximity): desktop rail + cart sheet. */
  onPay?: () => void;
}

export function CartPanel({ totals, onHoldOrder, onPay, onLineRemoved }: CartPanelProps) {
  const t = useT();
  const cart = usePOSStore((state) => state.cart);
  const updateQuantity = usePOSStore((state) => state.updateQuantity);
  const removeLine = usePOSStore((state) => state.removeLine);
  const clearCart = usePOSStore((state) => state.clearCart);
  const discount = usePOSStore((state) => state.discount);
  const priceTier = usePOSStore((state) => state.priceTier);
  const setPriceTier = usePOSStore((state) => state.setPriceTier);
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
  const discountApproval = usePOSStore((state) => state.discountApproval);
  const setDiscountApproval = usePOSStore((state) => state.setDiscountApproval);
  const products = usePOSStore((state) => state.products);
  // A non-manager cashier may enter a discount, but it only becomes
  // payable with a manager PIN approval in place (U2); the server
  // consumes the approval token on sync and rejects unapproved discounts.
  const needsManagerApproval = isManagedCashier && cashierSession?.cashierRole !== "manager";
  const approvalCovers = discountApprovalCovers(discountApproval, discount);
  const [discountMode, setDiscountMode] = useState<"amount" | "percent">("amount");
  const [percentText, setPercentText] = useState("");
  const [managerPin, setManagerPin] = useState("");
  const manualApproval = usePOSStore((state) => state.manualApproval);
  const setManualApproval = usePOSStore((state) => state.setManualApproval);
  const [manualPin, setManualPin] = useState("");
  const [manualApprovalBusy, setManualApprovalBusy] = useState(false);
  const [manualApprovalError, setManualApprovalError] = useState("");
  const manualTotal = manualCartTotal(cart);
  const manualCovered = manualApprovalCovers(manualApproval, manualTotal);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [approvalError, setApprovalError] = useState("");
  const [swipe, setSwipe] = useState<{id:string;x:number;startX:number}|null>(null);
  const [reprinting, setReprinting] = useState(false);
  const removeWithUndo = (lineId: string) => {
    const idx = cart.findIndex((i)=>i.lineId===lineId); if(idx<0) return;
    const item = cart[idx];
    removeLine(lineId);
    onLineRemoved?.(item.productName, () => {
      usePOSStore.setState((st)=> st.cart.some((i)=>i.lineId===lineId) ? st : { cart: [...st.cart.slice(0,idx), item, ...st.cart.slice(idx)] });
    });
  };

  // Percent mode keeps the amount in step with the cart: adding another
  // item re-derives the whole-kyat discount from the same percent.
  useEffect(() => {
    if (discountMode !== "percent") return;
    if (!percentText.trim()) {
      if (discount !== 0) setDiscount(0);
      return;
    }
    const percent = parsePercentInput(percentText);
    if (percent === null) return;
    const amount = discountAmountForPercent(totals.subtotal, percent);
    if (amount !== discount) {
      setDiscount(amount);
    }
  }, [discount, discountMode, percentText, setDiscount, totals.subtotal]);

  const approveDiscount = async () => {
    if (!activeClient?.storeId || !cashierSession?.token || !managerPin.trim() || discount <= 0) {
      return;
    }
    setApprovalBusy(true);
    setApprovalError("");
    try {
      const result = await approveTerminalDiscount(
        activeClient.storeId,
        cashierSession.token,
        managerPin.trim(),
        discount
      );
      if (result.approval) {
        setDiscountApproval(result.approval);
        setManagerPin("");
      } else {
        setApprovalError(
          result.errorKind === "unavailable"
            ? t("cart.discountApprovalUnavailable")
            : t("cart.discountApprovalFailed")
        );
      }
    } catch {
      setApprovalError(t("cart.discountApprovalFailed"));
    } finally {
      setApprovalBusy(false);
    }
  };
  // Batch C: manual items added under one approval can outgrow it
  // (quantity raised, held order resumed); re-approve the new total here.
  const approveManual = async () => {
    if (!activeClient?.storeId || !cashierSession?.token || !manualPin.trim() || manualTotal <= 0) {
      return;
    }
    setManualApprovalBusy(true);
    setManualApprovalError("");
    try {
      const result = await approveTerminalManualItem(
        activeClient.storeId,
        cashierSession.token,
        manualPin.trim(),
        manualTotal
      );
      if (result.approval) {
        setManualApproval(result.approval);
        setManualPin("");
      } else {
        setManualApprovalError(
          result.errorKind === "unavailable"
            ? t("sell.manualApprovalUnavailable")
            : t("sell.manualApprovalFailed")
        );
      }
    } catch {
      setManualApprovalError(t("sell.manualApprovalFailed"));
    } finally {
      setManualApprovalBusy(false);
    }
  };
  // Reprint recovery: the last completed sale's receipt stays on this
  // terminal (printer jam after checkout used to be a dead end).
  const receiptStoreId = activeClient?.storeId ?? activeClientId;
  const [lastReceipt, setLastReceipt] = useState<LastReceipt | null>(() => getLastReceipt(receiptStoreId));
  const [reprintError, setReprintError] = useState("");
  const [reprintConfirmOpen, setReprintConfirmOpen] = useState(false);
  useEffect(() => {
    const refresh = () => setLastReceipt(getLastReceipt(receiptStoreId));
    refresh();
    window.addEventListener("nexamint:last-receipt-changed", refresh);
    return () => window.removeEventListener("nexamint:last-receipt-changed", refresh);
  }, [receiptStoreId]);
  const reprintLast = async () => {
    if (!lastReceipt || reprinting) return;
    setReprinting(true);
    setReprintConfirmOpen(false);
    setReprintError("");
    try {
      await printReceipt(lastReceipt.transaction, lastReceipt.printerSettings, { reprint: true });
    } catch (error) {
      setReprintError(
        t("sync.reprintFailed", { message: error instanceof Error ? error.message : t("pay.printFailed") })
      );
    } finally { setReprinting(false); }
  };

  return (
    <section className="cart-panel">
      <header>
        <div>
          <ReceiptText size={20} />
          <strong>{activeOrderId ? t("cart.openOrder") : t("cart.currentSale")}</strong>
        </div>
        <HoldConfirmButton
          onHoldComplete={clearCart}
          disabled={cart.length === 0}
          title={`${t("cart.clearCart")} — hold to confirm (F8)`}
          aria-label={`${t("cart.clearCart")} — hold to confirm`}
        >
          <Trash2 size={17} />
        </HoldConfirmButton>
      </header>

      <div className="cart-lines">
        {cart.length === 0 && <p className="empty-state">{t("cart.empty")}</p>}
        {cart.map((item) => (
          <article key={item.lineId} className={`cart-line ${swipe?.id===item.lineId?"is-swiping":""}`}
            style={swipe?.id===item.lineId?{transform:`translateX(${swipe.x}px)`,opacity:Math.max(.45,1-Math.abs(swipe.x)/220)}:undefined}
            onPointerDown={(e)=>{ if((e.target as HTMLElement).closest("button,input")) return; setSwipe({id:item.lineId,x:0,startX:e.clientX}); }}
            onPointerMove={(e)=>{ if(swipe?.id===item.lineId) setSwipe({...swipe,x:Math.min(0,e.clientX-swipe.startX)}); }}
            onPointerUp={()=>{ if(swipe?.id===item.lineId && swipe.x<-72) removeWithUndo(item.lineId); setSwipe(null); }}
            onPointerCancel={()=>setSwipe(null)}>
            <div className="line-copy">
              <strong title={item.productName}>{item.productName}</strong>
              <span>
                {formatMoney(item.unitPrice)}
                {item.variantLabel ? ` · ${item.variantLabel}` : ""}
                {item.batchNumber ? ` · ${item.batchNumber}` : ""}
                {item.serialNumber ? ` · ${item.serialNumber}` : ""}
                {activeOrderId && item.roundNumber ? ` · ${t("cart.round", { round: item.roundNumber })}` : ""}
              </span>
              {(() => {
                const product = products.find((entry) => entry.id === item.productId);
                const fefo = product
                  ? expirySummary(product, yangonBusinessDate(), product.expiryAlertDays ?? DEFAULT_EXPIRY_ALERT_DAYS).fefoLot
                  : undefined;
                return fefo?.expiryDate ? (
                  <small className="fefo-hint">
                    {t("expiry.fefoSellFirst", { batch: fefo.batchNumber ?? "-", date: fefo.expiryDate })}
                  </small>
                ) : null;
              })()}
            </div>
            <div className="qty-stepper">
              <button
                type="button"
                aria-label="-"
                onClick={() =>
                  updateQuantity(
                    item.lineId,
                    item.quantity - quantityStep(products.find((product) => product.id === item.productId)?.unitLabel, item.quantity)
                  )
                }
              >
                <Minus size={14} />
              </button>
              <input
                key={`${item.lineId}:${item.quantity}`}
                className="qty-input"
                inputMode="decimal"
                defaultValue={formatQuantity(item.quantity)}
                aria-label={t("cart.quantity")}
                onBlur={(event) => {
                  const parsed = parseQuantityInput(event.target.value);
                  if (parsed === null) {
                    event.target.value = formatQuantity(item.quantity);
                    return;
                  }
                  updateQuantity(item.lineId, parsed);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.currentTarget.blur();
                  } else if (event.key === "Escape") {
                    event.currentTarget.value = formatQuantity(item.quantity);
                    event.currentTarget.blur();
                  }
                }}
              />
              <button
                type="button"
                aria-label="+"
                onClick={() =>
                  updateQuantity(
                    item.lineId,
                    item.quantity + quantityStep(products.find((product) => product.id === item.productId)?.unitLabel, item.quantity)
                  )
                }
              >
                <Plus size={14} />
              </button>
            </div>
            <strong>{formatMoney(item.unitPrice * item.quantity)}</strong>
            <button className="line-remove" type="button" onClick={() => removeWithUndo(item.lineId)} title={t("cart.removeLine")} aria-label={t("cart.removeLine")}>
              <Trash2 size={15} />
            </button>
          </article>
        ))}
      </div>

      {enabledModules.includes("wholesale") && (
        <div className="price-tier-toggle" role="group" aria-label={t("trade.priceTier")}>
          <button type="button" className={priceTier === "retail" ? "active" : ""} onClick={() => setPriceTier("retail")}>
            {t("trade.retail")}
          </button>
          <button type="button" className={priceTier === "wholesale" ? "active" : ""} onClick={() => setPriceTier("wholesale")}>
            {t("trade.wholesale")}
          </button>
        </div>
      )}
      <div className="discount-field">
        <span>
          {t("cart.discount")}
          {needsManagerApproval && <ShieldCheck size={15} aria-label={t("cart.managerApprovalRequired")} />}
        </span>
        <div className="discount-entry">
          {discountMode === "amount" ? (
            <input
              inputMode="numeric"
              value={discount || ""}
              onChange={(event) => setDiscount(Number(event.target.value) || 0)}
              placeholder="0"
              aria-label={t("cart.discount")}
            />
          ) : (
            <input
              inputMode="decimal"
              value={percentText}
              onChange={(event) => setPercentText(event.target.value)}
              placeholder="0"
              aria-label={t("cart.discount")}
            />
          )}
          <div className="discount-mode-toggle" role="group" aria-label={t("cart.discount")}>
            <button
              type="button"
              className={discountMode === "amount" ? "active" : ""}
              onClick={() => setDiscountMode("amount")}
            >
              {t("cart.discountAmount")}
            </button>
            <button
              type="button"
              className={discountMode === "percent" ? "active" : ""}
              onClick={() => {
                setPercentText(
                  totals.subtotal > 0 && discount > 0
                    ? String(Math.round((discount / totals.subtotal) * 1000) / 10)
                    : ""
                );
                setDiscountMode("percent");
              }}
            >
              {t("cart.discountPercent")}
            </button>
          </div>
        </div>
        {needsManagerApproval && discount > 0 && approvalCovers && (
          <small className="discount-approved">
            {t("cart.discountApprovedBy", { name: discountApproval?.managerName ?? "" })}
          </small>
        )}
        {needsManagerApproval && discount > 0 && !approvalCovers && (
          <div className="manager-pin-entry">
            <input
              type="password"
              inputMode="numeric"
              autoComplete="off"
              key={approvalError || "pin"} className={approvalError ? "pin-shake" : undefined} value={managerPin}
              onChange={(event) => setManagerPin(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void approveDiscount();
              }}
              placeholder={t("cart.managerPin")}
              aria-label={t("cart.managerPin")}
              disabled={approvalBusy}
            />
            <button type="button" onClick={() => void approveDiscount()} disabled={approvalBusy || !managerPin.trim()}>
              {t("cart.approveDiscount")}
            </button>
          </div>
        )}
        {needsManagerApproval && discount > 0 && !approvalCovers && !approvalError && (
          <small>{t("cart.managerPinForDiscount")}</small>
        )}
        {approvalError && (
          <small className="discount-approval-error" role="alert">
            {approvalError}
          </small>
        )}
      </div>

      {needsManagerApproval && manualTotal > 0 && (
        <div className="cart-discount manual-approval">
          {manualCovered ? (
            <small className="discount-approved">
              {t("sell.manualApprovedBy", { name: manualApproval?.managerName ?? "" })}
            </small>
          ) : (
            <>
              <div className="manager-pin-entry">
                <input
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  key={manualApprovalError || "pin"} className={manualApprovalError ? "pin-shake" : undefined} value={manualPin}
                  onChange={(event) => setManualPin(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void approveManual();
                  }}
                  placeholder={t("sell.manualManagerPin")}
                  aria-label={t("sell.manualManagerPin")}
                  disabled={manualApprovalBusy}
                />
                <button
                  type="button"
                  onClick={() => void approveManual()}
                  disabled={manualApprovalBusy || !manualPin.trim()}
                >
                  {t("cart.manualApproveTotal", { amount: formatMoney(manualTotal) })}
                </button>
              </div>
              {!manualApprovalError && <small>{t("cart.manualNeedsApproval")}</small>}
              {manualApprovalError && (
                <small className="discount-approval-error" role="alert">
                  {manualApprovalError}
                </small>
              )}
            </>
          )}
        </div>
      )}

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
          <strong><RollingMoney value={totals.total} /></strong>
        </div>
        {onHoldOrder && enabledModules.includes("open_orders") && (
          <button
            className="hold-order-button cart-hold-button"
            type="button"
            onClick={onHoldOrder}
            disabled={cart.length === 0}
            title={`${t("cart.holdOrderTitle")} (F4)`}
          >
            <Save size={17} />
            <span>{t("cart.holdOrder")}</span>
            <kbd aria-hidden="true">F4</kbd>
          </button>
        )}
        {onPay && (
          <button
            className="cart-pay-button"
            type="button"
            onClick={onPay}
            disabled={cart.length === 0}
            aria-label={t("checkout.payAmount", { amount: formatMoney(totals.total) })}
          >
            <BadgeDollarSign size={20} />
            <span>{t("checkout.pay")}</span>
            <strong><RollingMoney value={totals.total} /></strong>
          </button>
        )}
        {lastReceipt && (
          <button
            className="reprint-last-button"
            type="button"
            onClick={() => setReprintConfirmOpen(true)}
            title={`${t("cart.reprintLast")} · ${lastReceipt.transaction.transactionNumber}`}
          >
            <Printer size={16} />
            <span className="reprint-label">{t("cart.reprintLast")}</span>
            <span className="reprint-id">· {lastReceipt.transaction.transactionNumber}</span>
          </button>
        )}
        {reprintError && <p className="reprint-error" role="alert">{reprintError}</p>}
      </footer>
      {reprintConfirmOpen && lastReceipt && (
        <ReprintConfirmModal
          receiptNumber={lastReceipt.transaction.transactionNumber}
          total={lastReceipt.transaction.totals.total}
          onCancel={() => setReprintConfirmOpen(false)}
          onConfirm={() => void reprintLast()}
        />
      )}
    </section>
  );
}
