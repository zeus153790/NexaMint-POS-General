import { CircleAlert, RotateCcw, Search, ShieldCheck } from "lucide-react";
import { useMemo, useState } from "react";
import { CashShiftPanel } from "./CashShiftPanel";
import { isSupabaseUuid } from "../services/catalogService";
import { getReceiptSettings } from "../services/receiptSettings";
import {
  openBrowserReceiptWindow,
  printBrowserReturnReceipt,
  printEscPosSerialReturnReceipt,
  requestEscPosSerialPort
} from "../services/receiptPrinter";
import { findReturnableSale, processPosReturn, type ReturnableSale } from "../services/returnService";
import { isSupabaseConfigured } from "../services/supabase";
import { getCashierTerminalSession } from "../services/terminalSession";
import { usePOSStore } from "../stores/posStore";
import type { PaymentMethod } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

const refundMethods: Array<{ id: Exclude<PaymentMethod, "split">; label: string }> = [
  { id: "cash", label: "Cash" },
  { id: "mmqr", label: "MMQR" },
  { id: "kbzpay", label: "KBZPay" },
  { id: "wavepay", label: "WavePay" },
  { id: "aya_pay", label: "AYA Pay" },
  { id: "cb_pay", label: "CB Pay" },
  { id: "bank_transfer", label: "Bank" }
];

interface ReturnsPanelProps {
  onCompleted?: () => void;
}

function parseQuantity(value: string) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function ReturnsPanel({ onCompleted }: ReturnsPanelProps) {
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const clients = usePOSStore((state) => state.clients);
  const cart = usePOSStore((state) => state.cart);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const storeName = usePOSStore((state) => state.storeName);
  const cashierName = usePOSStore((state) => state.cashierName);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const activeClient = clients.find((client) => client.id === activeClientId);
  const storeId = activeClient?.storeId ?? "";
  const terminalSession = getCashierTerminalSession(storeId);
  const isManagerTerminal = sessionRole === "client" && terminalSession?.cashierRole === "manager";
  const isSupported = isManagerTerminal && isSupabaseConfigured && isSupabaseUuid(storeId) && Boolean(terminalSession?.token);
  const [receiptNumber, setReceiptNumber] = useState("");
  const [sale, setSale] = useState<ReturnableSale>();
  const [lineQuantities, setLineQuantities] = useState<Record<string, string>>({});
  const [restockLines, setRestockLines] = useState<Record<string, boolean>>({});
  const [refundMethod, setRefundMethod] = useState<Exclude<PaymentMethod, "split">>("cash");
  const [reason, setReason] = useState("");
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);

  const selectedLines = useMemo(
    () =>
      sale?.items
        .map((item) => ({
          originalTransactionItemId: item.id,
          quantity: Math.min(item.availableQuantity, parseQuantity(lineQuantities[item.id] ?? "")),
          restock: item.canRestock && restockLines[item.id] !== false
        }))
        .filter((line) => line.quantity > 0) ?? [],
    [lineQuantities, restockLines, sale]
  );

  const estimatedMerchandiseRefund = useMemo(() => {
    if (!sale) {
      return 0;
    }
    return sale.items.reduce((sum, item) => {
      const quantity = Math.min(item.availableQuantity, parseQuantity(lineQuantities[item.id] ?? ""));
      return sum + quantity * item.unitPrice;
    }, 0);
  }, [lineQuantities, sale]);

  const estimatedTaxRefund = useMemo(() => {
    if (!sale || estimatedMerchandiseRefund <= 0 || sale.merchandiseTotal <= 0 || sale.tax <= 0) {
      return 0;
    }

    const cumulativeMerchandise = Math.min(
      sale.merchandiseTotal,
      sale.returnedMerchandiseTotal + estimatedMerchandiseRefund
    );
    const cumulativeTax = cumulativeMerchandise >= sale.merchandiseTotal - 0.005
      ? sale.tax
      : Math.round((sale.tax * cumulativeMerchandise) / sale.merchandiseTotal);
    return Math.max(0, Math.min(sale.tax - sale.returnedTaxTotal, cumulativeTax - sale.returnedTaxTotal));
  }, [estimatedMerchandiseRefund, sale]);

  const estimatedRefund = estimatedMerchandiseRefund + estimatedTaxRefund;

  const findReceipt = async () => {
    if (!isSupported || !terminalSession) {
      setStatus("Sign in with a manager PIN and open a manager cash shift before processing returns.");
      return;
    }
    if (!receiptNumber.trim()) {
      setStatus("Enter the receipt number to find the completed sale.");
      return;
    }
    if (cart.length) {
      setStatus("Finish or clear the active sale before processing a return.");
      return;
    }

    setLoading(true);
    setStatus("");
    try {
      const result = await findReturnableSale(storeId, receiptNumber, terminalSession.token);
      if (result.sale) {
        setSale(result.sale);
        setRefundMethod(result.sale.paymentMethod === "split" ? "cash" : result.sale.paymentMethod);
        setLineQuantities({});
        setRestockLines(
          Object.fromEntries(result.sale.items.filter((item) => item.canRestock).map((item) => [item.id, true]))
        );
        setReason("");
        setStatus(
          result.sale.items.some((item) => item.availableQuantity > 0)
            ? "Receipt found. Select only the quantities the customer is returning."
            : "Every item on this receipt has already been returned."
        );
      } else {
        setSale(undefined);
        setStatus(result.error ?? result.skippedReason ?? "Receipt could not be found.");
      }
    } finally {
      setLoading(false);
    }
  };

  const submitReturn = async () => {
    if (!sale || !isSupported || !terminalSession) {
      return;
    }
    if (!selectedLines.length) {
      setStatus("Select at least one quantity to return.");
      return;
    }
    if (!reason.trim()) {
      setStatus("Enter a short return reason for the audit trail.");
      return;
    }
    if (cart.length) {
      setStatus("Finish or clear the active sale before processing a return.");
      return;
    }

    const printerSettings = getReceiptSettings(storeId);
    const shouldBrowserPrint = printerSettings.printerType === "browser" && enabledModules.includes("browser_print");
    const shouldUseSerialPrinter = printerSettings.printerType === "escpos_serial" && enabledModules.includes("escpos_print");
    // Start permission-gated printer work while this remains a direct manager click.
    const browserReceiptWindow = shouldBrowserPrint ? openBrowserReceiptWindow() : null;
    const serialPortRequest = shouldUseSerialPrinter ? requestEscPosSerialPort() : null;
    setLoading(true);
    try {
      const result = await processPosReturn(
        storeId,
        sale.id,
        selectedLines,
        refundMethod,
        reason,
        terminalSession.token
      );
      if (result.transactionNumber) {
        const receipt = {
          storeName,
          managerName: cashierName,
          transactionNumber: result.transactionNumber,
          originalTransactionNumber: sale.transactionNumber,
          createdAt: new Date().toISOString(),
          refundMethod,
          refundAmount: result.refundAmount ?? 0,
          merchandiseRefund: result.merchandiseRefund ?? estimatedMerchandiseRefund,
          refundTax: result.refundTax ?? estimatedTaxRefund,
          reason: reason.trim(),
          items: sale.items.flatMap((item) => {
            const selected = selectedLines.find((line) => line.originalTransactionItemId === item.id);
            return selected
              ? [{ productName: item.productName, sku: item.sku, quantity: selected.quantity, unitPrice: item.unitPrice, restocked: selected.restock }]
              : [];
          })
        };
        let receiptMessage = "Return saved.";
        try {
          if (shouldUseSerialPrinter) {
            const port = await serialPortRequest;
            if (!port) {
              throw new Error("Thermal printer connection was not started.");
            }
            await printEscPosSerialReturnReceipt(receipt, printerSettings, port);
            receiptMessage = "Return saved and sent to thermal printer.";
          } else if (shouldBrowserPrint && browserReceiptWindow) {
            printBrowserReturnReceipt(receipt, printerSettings, browserReceiptWindow);
            receiptMessage = "Return saved and opened the refund receipt.";
          } else if (shouldBrowserPrint) {
            receiptMessage = "Return saved. Browser blocked the refund receipt.";
          }
        } catch (error) {
          browserReceiptWindow?.close();
          const message = error instanceof Error ? error.message : "Refund receipt could not print.";
          receiptMessage = `Return saved. Refund receipt could not print: ${message}`;
        }
        window.dispatchEvent(new Event("nexamint:cash-shift-refresh"));
        setStatus(`${receiptMessage} Refund ${formatMoney(result.refundAmount ?? 0)}.`);
        setSale(undefined);
        setLineQuantities({});
        setRestockLines({});
        setReason("");
        setReceiptNumber("");
        onCompleted?.();
      } else {
        browserReceiptWindow?.close();
        setStatus(result.error ?? result.skippedReason ?? "The return could not be completed.");
      }
    } catch (error) {
      browserReceiptWindow?.close();
      setStatus(error instanceof Error ? error.message : "The return could not be completed.");
    } finally {
      setLoading(false);
    }
  };

  if (!isManagerTerminal) {
    return (
      <section className="return-access-note" aria-label="Returns access">
        <ShieldCheck size={22} />
        <div>
          <strong>Manager approval required</strong>
          <span>Returns are available only after a manager signs into this POS terminal with a manager PIN.</span>
        </div>
      </section>
    );
  }

  return (
    <section className="returns-shell">
      <CashShiftPanel />

      <article className="return-panel">
        <header>
          <div>
            <RotateCcw size={21} />
            <div>
              <strong>Receipt return</strong>
              <span>Find a completed receipt, refund only the approved lines, and return sellable stock to this shop.</span>
            </div>
          </div>
          <span className="return-guard"><ShieldCheck size={15} /> Manager + open shift</span>
        </header>

        {!isSupported && (
          <p className="return-status error">
            Connect this terminal to Supabase before processing manager returns.
          </p>
        )}

        <div className="return-search-row">
          <label>
            Receipt number
            <input
              value={receiptNumber}
              onChange={(event) => setReceiptNumber(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  void findReceipt();
                }
              }}
              placeholder="Example: POS-1234567890-ABC123"
              disabled={loading}
            />
          </label>
          <button type="button" onClick={() => void findReceipt()} disabled={loading || !isSupported}>
            <Search size={18} />
            Find receipt
          </button>
        </div>

        {sale && (
          <div className="return-workspace">
            <section className="return-receipt-summary">
              <div>
                <span>Source receipt</span>
                <strong>{sale.transactionNumber}</strong>
              </div>
              <div>
                <span>Original sale</span>
                <strong>{formatMoney(sale.total)}</strong>
              </div>
              <div>
                <span>Sold by</span>
                <strong>{sale.cashierName}</strong>
                <small>{formatDateTime(sale.createdAt)}</small>
              </div>
            </section>

            <section className="return-lines" aria-label="Return items">
              {sale.items.map((item) => {
                const quantity = lineQuantities[item.id] ?? "";
                const isFullyReturned = item.availableQuantity <= 0;
                return (
                  <article key={item.id} className={isFullyReturned ? "returned" : ""}>
                    <div className="return-line-copy">
                      <strong>{item.productName}</strong>
                      <span>{item.sku || "No SKU"}</span>
                      <small>
                        Sold {item.quantity} · available to return {item.availableQuantity} · {formatMoney(item.unitPrice)} each
                      </small>
                    </div>
                    <label>
                      Return qty
                      <input
                        type="number"
                        inputMode="decimal"
                        min="0"
                        max={item.availableQuantity}
                        step="any"
                        value={quantity}
                        onChange={(event) =>
                          setLineQuantities((current) => ({ ...current, [item.id]: event.target.value }))
                        }
                        disabled={loading || isFullyReturned}
                      />
                    </label>
                    {item.canRestock ? (
                      <label className="return-restock-toggle">
                        <input
                          type="checkbox"
                          checked={restockLines[item.id] !== false}
                          onChange={(event) =>
                            setRestockLines((current) => ({ ...current, [item.id]: event.target.checked }))
                          }
                          disabled={loading || isFullyReturned}
                        />
                        Restock
                      </label>
                    ) : (
                      <span className="return-no-restock">Manual item</span>
                    )}
                  </article>
                );
              })}
            </section>

            <section className="return-payment-panel">
              <div className="return-estimate">
                <span>Estimated merchandise refund</span>
                <strong>{formatMoney(estimatedRefund)}</strong>
                <small>
                  {estimatedTaxRefund > 0
                    ? `${formatMoney(estimatedMerchandiseRefund)} merchandise + ${formatMoney(estimatedTaxRefund)} tax.`
                    : "No refundable tax is included on this selection."}
                </small>
              </div>
              <div className="return-methods" aria-label="Refund method">
                {refundMethods.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={refundMethod === item.id ? "active" : ""}
                    onClick={() => setRefundMethod(item.id)}
                    disabled={loading}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <label className="return-reason-field">
                Return reason
                <input
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  placeholder="Damaged, wrong item, customer changed mind..."
                  disabled={loading}
                />
              </label>
              <button
                className="return-submit"
                type="button"
                onClick={() => void submitReturn()}
                disabled={loading || !selectedLines.length}
              >
                <RotateCcw size={18} />
                {loading ? "Saving return..." : `Confirm ${formatMoney(estimatedRefund)} return`}
              </button>
            </section>
          </div>
        )}

        {status && (
          <p className={`return-status ${status.includes("could not") || status.includes("not found") || status.includes("required") ? "error" : ""}`}>
            {status.includes("required") && <CircleAlert size={16} />}
            {status}
          </p>
        )}
      </article>
    </section>
  );
}
