import { useEffect, useMemo, useState } from "react";
import { Banknote, CreditCard, Printer, QrCode, X } from "lucide-react";
import { queueTransaction } from "../services/offlineQueue";
import { printBrowserReceipt, printEscPosSerialReceipt } from "../services/receiptPrinter";
import { calculateCartTotals, usePOSStore } from "../stores/posStore";
import type { PaymentMethod, PrinterSettings } from "../types/pos";
import { formatMoney } from "../utils/currency";

interface PaymentModalProps {
  open: boolean;
  onClose: () => void;
}

const paymentMethods: Array<{ id: PaymentMethod; label: string; icon: typeof Banknote }> = [
  { id: "cash", label: "Cash", icon: Banknote },
  { id: "kbzpay", label: "KBZPay", icon: QrCode },
  { id: "wavepay", label: "WavePay", icon: QrCode },
  { id: "bank_transfer", label: "Bank", icon: CreditCard }
];

function getCashTenderOptions(total: number) {
  if (total <= 0) {
    return [0];
  }

  const rounded500 = Math.ceil(total / 500) * 500;
  const rounded1000 = Math.ceil(total / 1000) * 1000;
  const rounded5000 = Math.ceil(total / 5000) * 5000;

  return Array.from(new Set([total, rounded500, rounded1000, rounded5000, total + 1000, total + 5000]))
    .filter((amount) => amount >= total)
    .sort((first, second) => first - second)
    .slice(0, 5);
}

export function PaymentModal({ open, onClose }: PaymentModalProps) {
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [cashMode, setCashMode] = useState<"exact" | "custom">("exact");
  const [amountReceived, setAmountReceived] = useState("");
  const [reference, setReference] = useState("");
  const [status, setStatus] = useState("");
  const [printerSettings, setPrinterSettings] = useState<PrinterSettings>({
    printerType: "browser",
    paperWidth: "80mm",
    receiptFooter: "Thank you. Please come again."
  });
  const cart = usePOSStore((state) => state.cart);
  const discount = usePOSStore((state) => state.discount);
  const taxRate = usePOSStore((state) => state.taxRate);
  const clearCart = usePOSStore((state) => state.clearCart);
  const completeSale = usePOSStore((state) => state.completeSale);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const cashierName = usePOSStore((state) => state.cashierName);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const clients = usePOSStore((state) => state.clients);
  const storeName = usePOSStore((state) => state.storeName);
  const totals = useMemo(() => calculateCartTotals(cart, discount, taxRate), [cart, discount, taxRate]);
  const cashTenderOptions = useMemo(() => getCashTenderOptions(totals.total), [totals.total]);
  const cashReceived = method === "cash" && cashMode === "custom" ? Number(amountReceived || totals.total) : totals.total;
  const change = method === "cash" ? Math.max(0, cashReceived - totals.total) : 0;

  useEffect(() => {
    if (!open) {
      return;
    }

    setMethod("cash");
    setCashMode("exact");
    setAmountReceived("");
    setReference("");
    setStatus("");
  }, [open]);

  if (!open) {
    return null;
  }

  const completePayment = async () => {
    if (cart.length === 0) {
      return;
    }

    if (method === "cash" && cashReceived < totals.total) {
      setStatus("Cash received is less than the sale total.");
      return;
    }

    const createdAt = new Date().toISOString();
    completeSale(createdAt);
    const activeClient = clients.find((client) => client.id === activeClientId);
    const transaction = {
      localId: crypto.randomUUID(),
      storeId: activeClient?.storeId ?? activeClientId,
      storeName,
      transactionNumber: `POS-${Date.now().toString().slice(-8)}`,
      cashierName,
      createdAt,
      items: cart,
      totals,
      payments: [
        {
          method,
          amount: totals.total,
          reference: reference || undefined
        }
      ],
      syncStatus: "queued" as const
    };

    await queueTransaction(transaction);

    try {
      if (printerSettings.printerType === "escpos_serial") {
        await printEscPosSerialReceipt(transaction, printerSettings);
      } else {
        printBrowserReceipt(transaction, printerSettings);
      }
      setStatus("Saved offline and sent to printer.");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Receipt print failed.";
      setStatus(`Saved offline. ${message}`);
    }

    clearCart();
    window.setTimeout(() => {
      setStatus("");
      onClose();
    }, 1800);
  };

  return (
    <div className="modal-backdrop">
      <section className="payment-modal" role="dialog" aria-modal="true" aria-label="Payment">
        <header>
          <div>
            <strong>Payment</strong>
            <span>{formatMoney(totals.total)}</span>
          </div>
          <button type="button" onClick={onClose} title="Close">
            <X size={18} />
          </button>
        </header>

        <div className="payment-methods">
          {paymentMethods.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className={method === item.id ? "active" : ""}
                onClick={() => setMethod(item.id)}
              >
                <Icon size={18} />
                {item.label}
              </button>
            );
          })}
        </div>

        {method === "cash" ? (
          <section className="cash-tender-panel" aria-label="Cash tender">
            <div className="cash-summary">
              <div>
                <span>Cash received</span>
                <strong>{formatMoney(cashReceived)}</strong>
              </div>
              <div>
                <span>Change</span>
                <strong>{formatMoney(change)}</strong>
              </div>
            </div>

            <div className="cash-quick-grid">
              {cashTenderOptions.map((amount) => {
                const isExact = amount === totals.total;
                const isActive = isExact ? cashMode === "exact" : cashMode === "custom" && Number(amountReceived) === amount;
                return (
                  <button
                    key={amount}
                    type="button"
                    className={isActive ? "active" : ""}
                    onClick={() => {
                      if (isExact) {
                        setCashMode("exact");
                        setAmountReceived("");
                      } else {
                        setCashMode("custom");
                        setAmountReceived(String(amount));
                      }
                    }}
                  >
                    <span>{isExact ? "Exact" : "Received"}</span>
                    <strong>{formatMoney(amount)}</strong>
                  </button>
                );
              })}
            </div>

            <label className="field-block compact">
              Custom received
              <input
                inputMode="numeric"
                value={cashMode === "custom" ? amountReceived : ""}
                onChange={(event) => {
                  setCashMode("custom");
                  setAmountReceived(event.target.value);
                }}
                onFocus={() => setCashMode("custom")}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    void completePayment();
                  }
                }}
                placeholder="Optional larger cash amount"
              />
            </label>
          </section>
        ) : (
          <label className="field-block qr-confirm">
            Reference number
            <input value={reference} onChange={(event) => setReference(event.target.value)} placeholder="Manual confirmation" />
            <span>Cashier confirms after customer payment.</span>
          </label>
        )}

        <section className="printer-box">
          <div>
            <Printer size={18} />
            <strong>Receipt</strong>
          </div>
          <label>
            Printer
            <select
              value={printerSettings.printerType}
              onChange={(event) =>
                setPrinterSettings((settings) => ({
                  ...settings,
                  printerType: event.target.value as PrinterSettings["printerType"]
                }))
              }
            >
              {enabledModules.includes("browser_print") && <option value="browser">Browser print</option>}
              {enabledModules.includes("escpos_print") && <option value="escpos_serial">ESC/POS WebSerial</option>}
            </select>
          </label>
          <label>
            Paper
            <select
              value={printerSettings.paperWidth}
              onChange={(event) =>
                setPrinterSettings((settings) => ({
                  ...settings,
                  paperWidth: event.target.value as PrinterSettings["paperWidth"]
                }))
              }
            >
              <option value="58mm">58mm</option>
              <option value="80mm">80mm</option>
            </select>
          </label>
        </section>

        <button className="complete-payment" type="button" onClick={completePayment}>
          {method === "cash" ? "Confirm cash sale + print" : "Confirm payment + print"}
        </button>
        {status && <p className="payment-status">{status}</p>}
      </section>
    </div>
  );
}
