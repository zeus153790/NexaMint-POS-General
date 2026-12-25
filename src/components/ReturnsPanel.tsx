import { CircleAlert, RotateCcw, Search, ShieldCheck } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { CashShiftPanel } from "./CashShiftPanel";
import { isSupabaseUuid } from "../services/catalogService";
import { getReceiptSettings } from "../services/receiptSettings";
import {
  openBrowserReceiptWindow,
  printBrowserReturnReceipt,
  printEscPosSerialReturnReceipt,
  requestEscPosSerialPort
} from "../services/receiptPrinter";
import {
  findReturnableSale,
  processPosReturn,
  resolveReturnAttempt,
  returnAttemptFingerprint,
  type ReturnAttempt,
  type ReturnableSale
} from "../services/returnService";
import { isSupabaseConfigured } from "../services/supabase";
import { queueCatalogOperation } from "../services/offlineQueue";
import { getCashierTerminalSession } from "../services/terminalSession";
import { usePOSStore } from "../stores/posStore";
import type { PaymentMethod } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";
import { useT } from "../i18n/language";
import { HoldConfirmButton } from "./motion";

const refundMethods: Array<{ id: Exclude<PaymentMethod, "split">; label: string }> = [
  { id: "cash", label: "Cash" },
  { id: "mmqr", label: "MMQR" },
  { id: "kbzpay", label: "KBZPay" },
  { id: "wavepay", label: "WavePay" },
  { id: "aya_pay", label: "AYA Pay" },
  { id: "cb_pay", label: "CB Pay" },
  { id: "bank_transfer", label: "Bank" },
  { id: "credit", label: "Credit (khaata)" }
];

interface ReturnsPanelProps {
  onCompleted?: () => void;
}

function parseQuantity(value: string) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function ReturnsPanel({ onCompleted }: ReturnsPanelProps) {
  const t = useT();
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
  // Stable idempotency key for the return attempt being submitted: a retry
  // of the unchanged return reuses it (server returns the original refund),
  // an edited or new return mints a fresh one. Cleared on success.
  const returnAttemptRef = useRef<ReturnAttempt | null>(null);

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
      setStatus(t("returns.signInManagerFirst"));
      return;
    }
    if (!receiptNumber.trim()) {
      setStatus(t("returns.enterReceiptNumber"));
      return;
    }
    if (cart.length) {
      setStatus(t("returns.finishSaleFirst"));
      return;
    }

    setLoading(true);
    setStatus("");
    try {
      returnAttemptRef.current = null;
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
            ? t("returns.receiptFound")
            : t("returns.allReturned")
        );
      } else {
        setSale(undefined);
        setStatus(result.error ?? result.skippedReason ?? t("returns.receiptNotFound"));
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
      setStatus(t("returns.selectQuantity"));
      return;
    }
    if (!reason.trim()) {
      setStatus(t("returns.enterReason"));
      return;
    }
    if (cart.length) {
      setStatus(t("returns.finishSaleFirst"));
      return;
    }

    const printerSettings = getReceiptSettings(storeId);
    const shouldBrowserPrint = printerSettings.printerType === "browser" && enabledModules.includes("browser_print");
    const shouldUseSerialPrinter = printerSettings.printerType === "escpos_serial" && enabledModules.includes("escpos_print");
    // Start permission-gated printer work while this remains a direct manager click.
    const browserReceiptWindow = shouldBrowserPrint ? openBrowserReceiptWindow() : null;
    const serialPortRequest = shouldUseSerialPrinter ? requestEscPosSerialPort() : null;
    const attempt = resolveReturnAttempt(
      returnAttemptRef.current,
      returnAttemptFingerprint(sale.id, selectedLines, refundMethod, reason)
    );
    returnAttemptRef.current = attempt;
    // Offline return (U4b): the receipt was already looked up; queue the
    // return with its idempotency key for the next manager sync instead
    // of losing it. Refund cash handling stays the manager's call.
    if (!navigator.onLine) {
      await queueCatalogOperation({
        localId: `return:${attempt.clientReturnId}`,
        storeId,
        operation: "pos_return",
        payload: {
          originalTransactionId: sale.id,
          receiptNumber: sale.transactionNumber,
          lines: selectedLines,
          refundMethod,
          reason: reason.trim(),
          clientReturnId: attempt.clientReturnId,
          estimatedRefund
        },
        createdAt: new Date().toISOString(),
        syncStatus: "queued"
      });
      returnAttemptRef.current = null;
      setStatus(t("returns.queuedOffline", { amount: formatMoney(estimatedRefund) }));
      setSale(undefined);
      setLineQuantities({});
      setRestockLines({});
      setReason("");
      setReceiptNumber("");
      return;
    }
    setLoading(true);
    try {
      const result = await processPosReturn(
        storeId,
        sale.id,
        selectedLines,
        refundMethod,
        reason,
        terminalSession.token,
        attempt.clientReturnId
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
        let receiptMessage = t("returns.saved");
        try {
          if (shouldUseSerialPrinter) {
            const port = await serialPortRequest;
            if (!port) {
              throw new Error(t("pay.thermalNotStarted"));
            }
            await printEscPosSerialReturnReceipt(receipt, printerSettings, port);
            receiptMessage = t("returns.savedThermal");
          } else if (shouldBrowserPrint && browserReceiptWindow) {
            printBrowserReturnReceipt(receipt, printerSettings, browserReceiptWindow);
            receiptMessage = t("returns.savedReceiptOpened");
          } else if (shouldBrowserPrint) {
            receiptMessage = t("returns.savedReceiptBlocked");
          }
        } catch (error) {
          browserReceiptWindow?.close();
          const message = error instanceof Error ? error.message : t("returns.printFailed");
          receiptMessage = t("returns.savedPrintFailed", { message });
        }
        returnAttemptRef.current = null;
        window.dispatchEvent(new Event("nexamint:cash-shift-refresh"));
        setStatus(t("returns.savedWithRefund", { message: receiptMessage, amount: formatMoney(result.refundAmount ?? 0) }));
        setSale(undefined);
        setLineQuantities({});
        setRestockLines({});
        setReason("");
        setReceiptNumber("");
        onCompleted?.();
      } else if (result.error && /fetch|network|offline/i.test(result.error)) {
        browserReceiptWindow?.close();
        await queueCatalogOperation({
          localId: `return:${attempt.clientReturnId}`,
          storeId,
          operation: "pos_return",
          payload: {
            originalTransactionId: sale.id,
            receiptNumber: sale.transactionNumber,
            lines: selectedLines,
            refundMethod,
            reason: reason.trim(),
            clientReturnId: attempt.clientReturnId,
            estimatedRefund
          },
          createdAt: new Date().toISOString(),
          syncStatus: "queued"
        });
        returnAttemptRef.current = null;
        setStatus(t("returns.queuedOffline", { amount: formatMoney(estimatedRefund) }));
        setSale(undefined);
        setLineQuantities({});
        setRestockLines({});
        setReason("");
        setReceiptNumber("");
      } else {
        browserReceiptWindow?.close();
        setStatus(result.error ?? result.skippedReason ?? t("returns.failed"));
      }
    } catch (error) {
      browserReceiptWindow?.close();
      setStatus(error instanceof Error ? error.message : t("returns.failed"));
    } finally {
      setLoading(false);
    }
  };

  if (!isManagerTerminal) {
    return (
      <section className="return-access-note" aria-label={t("returns.managerRequiredTitle")}>
        <ShieldCheck size={22} />
        <div>
          <strong>{t("returns.managerRequiredTitle")}</strong>
          <span>{t("returns.managerRequiredHint")}</span>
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
              <strong>{t("returns.title")}</strong>
              <span>{t("returns.hint")}</span>
            </div>
          </div>
          <span className="return-guard"><ShieldCheck size={15} /> {t("returns.managerOpenShift")}</span>
        </header>

        {!isSupported && (
          <p className="return-status error">{t("returns.connectFirst")}</p>
        )}

        <div className="return-search-row">
          <label>
            {t("returns.receiptNumber")}
            <input
              value={receiptNumber}
              onChange={(event) => setReceiptNumber(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  void findReceipt();
                }
              }}
              placeholder={t("returns.receiptPlaceholder")}
              disabled={loading}
            />
          </label>
          <button type="button" onClick={() => void findReceipt()} disabled={loading || !isSupported}>
            <Search size={18} />
            {t("returns.findReceipt")}
          </button>
        </div>

        {sale && (
          <div className="return-workspace">
            <section className="return-receipt-summary">
              <div>
                <span>{t("returns.sourceReceipt")}</span>
                <strong>{sale.transactionNumber}</strong>
              </div>
              <div>
                <span>{t("returns.originalSale")}</span>
                <strong>{formatMoney(sale.total)}</strong>
              </div>
              <div>
                <span>{t("returns.soldBy")}</span>
                <strong>{sale.cashierName}</strong>
                <small>{formatDateTime(sale.createdAt)}</small>
              </div>
            </section>

            <section className="return-lines" aria-label={t("returns.title")}>
              {sale.items.map((item) => {
                const quantity = lineQuantities[item.id] ?? "";
                const isFullyReturned = item.availableQuantity <= 0;
                return (
                  <article key={item.id} className={isFullyReturned ? "returned" : ""}>
                    <div className="return-line-copy">
                      <strong>{item.productName}</strong>
                      <span>{item.sku || t("returns.noSku")}</span>
                      <small>
                        {t("returns.soldAvailable", { sold: item.quantity, available: item.availableQuantity, price: formatMoney(item.unitPrice) })}
                      </small>
                    </div>
                    <label>
                      {t("returns.returnQty")}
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
                        {t("returns.restock")}
                      </label>
                    ) : (
                      <span className="return-no-restock">{t("returns.manualItem")}</span>
                    )}
                  </article>
                );
              })}
            </section>

            <section className="return-payment-panel">
              <div className="return-estimate">
                <span>{t("returns.estimatedRefund")}</span>
                <strong>{formatMoney(estimatedRefund)}</strong>
                <small>
                  {estimatedTaxRefund > 0
                    ? t("returns.refundBreakdown", { merchandise: formatMoney(estimatedMerchandiseRefund), tax: formatMoney(estimatedTaxRefund) })
                    : t("returns.noTaxRefund")}
                </small>
              </div>
              <div className="return-methods" aria-label={t("returns.title")}>
                {refundMethods.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={refundMethod === item.id ? "active" : ""}
                    onClick={() => setRefundMethod(item.id)}
                    disabled={loading}
                  >
                    {item.id === "cash" ? t("pay.cash") : item.id === "bank_transfer" ? t("pay.bank") : item.id === "credit" ? t("pay.credit") : item.label}
                  </button>
                ))}
              </div>
              <label className="return-reason-field">
                {t("returns.reason")}
                <input
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  placeholder={t("returns.reasonPlaceholder")}
                  disabled={loading}
                />
              </label>
              <HoldConfirmButton
                className="return-submit"
                onHoldComplete={() => void submitReturn()}
                disabled={loading || !selectedLines.length}
                aria-label={`${t("returns.confirmReturn", { amount: formatMoney(estimatedRefund) })} — hold to confirm`}
              >
                <RotateCcw size={18} />
                {loading ? t("returns.saving") : `${t("returns.confirmReturn", { amount: formatMoney(estimatedRefund) })} · hold`}
              </HoldConfirmButton>
            </section>
          </div>
        )}

        {status && (
          <p className={`return-status ${/could not|not found|required|မရပါ|ရှာမတွေ့ပါ|လိုသည်/.test(status) ? "error" : ""}`}>
            {/required|လိုသည်/.test(status) && <CircleAlert size={16} />}
            {status}
          </p>
        )}
      </article>
    </section>
  );
}
