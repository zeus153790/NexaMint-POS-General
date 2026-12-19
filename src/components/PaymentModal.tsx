import { useEffect, useMemo, useRef, useState } from "react";
import { Banknote, Copy, CreditCard, Printer, QrCode, Settings2, UserRound, WalletCards, X } from "lucide-react";
import { useCashierShortcuts } from "../hooks/useCashierShortcuts";
import { listTerminalCustomers } from "../services/customerService";
import { deleteTransaction, getQueuedOpenOrders, queueTransaction } from "../services/offlineQueue";
import { markOpenOrderCheckoutPending, saveOpenOrder } from "../services/openOrderService";
import { defaultPrinterSettings, getReceiptSettings, saveReceiptSettings } from "../services/receiptSettings";
import {
  openBrowserReceiptWindow,
  printBrowserReceipt,
  printEscPosSerialReceipt,
  requestEscPosSerialPort
} from "../services/receiptPrinter";
import { isSupabaseUuid } from "../services/catalogService";
import { listTerminalPaymentAccounts } from "../services/myanmarRetailService";
import { isSupabaseConfigured } from "../services/supabase";
import { syncQueuedTransactions } from "../services/syncService";
import { getCashierTerminalSession } from "../services/terminalSession";
import { calculateCartTotals, usePOSStore } from "../stores/posStore";
import type { OpenOrder, PaymentMethod, POSTransaction, PrinterSettings, StorePaymentAccount, TerminalCustomer } from "../types/pos";
import { formatMoney } from "../utils/currency";

interface PaymentModalProps {
  open: boolean;
  onClose: () => void;
}

const paymentMethods: Array<{ id: PaymentMethod; label: string; icon: typeof Banknote }> = [
  { id: "cash", label: "Cash", icon: Banknote },
  { id: "mmqr", label: "MMQR", icon: QrCode },
  { id: "kbzpay", label: "KBZPay", icon: QrCode },
  { id: "wavepay", label: "WavePay", icon: QrCode },
  { id: "aya_pay", label: "AYA Pay", icon: WalletCards },
  { id: "cb_pay", label: "CB Pay", icon: WalletCards },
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
  const [isCompleting, setIsCompleting] = useState(false);
  const [receiptOptionsOpen, setReceiptOptionsOpen] = useState(false);
  const [paymentAccounts, setPaymentAccounts] = useState<StorePaymentAccount[]>([]);
  const [selectedPaymentAccountId, setSelectedPaymentAccountId] = useState("");
  const [paymentAccountNote, setPaymentAccountNote] = useState("");
  const [paymentAccountsLoading, setPaymentAccountsLoading] = useState(false);
  const [terminalCustomers, setTerminalCustomers] = useState<TerminalCustomer[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<TerminalCustomer | null>(null);
  const [customerQuery, setCustomerQuery] = useState("");
  const [customerLookupNote, setCustomerLookupNote] = useState("");
  const [customersLoading, setCustomersLoading] = useState(false);
  // State updates are asynchronous; this closes the tiny gap between two rapid clicks.
  const completionInFlightRef = useRef(false);
  const [printerSettings, setPrinterSettings] = useState<PrinterSettings>(defaultPrinterSettings);
  const cart = usePOSStore((state) => state.cart);
  const discount = usePOSStore((state) => state.discount);
  const taxRate = usePOSStore((state) => state.taxRate);
  const clearCart = usePOSStore((state) => state.clearCart);
  const activeOrderId = usePOSStore((state) => state.activeOrderId);
  const completeSale = usePOSStore((state) => state.completeSale);
  const canCompleteSale = usePOSStore((state) => state.canCompleteSale);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const cashierName = usePOSStore((state) => state.cashierName);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const clients = usePOSStore((state) => state.clients);
  const branches = usePOSStore((state) => state.branches);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const storeName = usePOSStore((state) => state.storeName);
  const forceOffline = usePOSStore((state) => state.forceOffline);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const activeClient = useMemo(() => clients.find((client) => client.id === activeClientId), [activeClientId, clients]);
  const activeBranch = useMemo(
    () => branches.find((branch) => branch.id === activeBranchId && branch.isActive) ?? branches.find((branch) => branch.isActive),
    [activeBranchId, branches]
  );
  const receiptStoreId = activeClient?.storeId ?? activeClientId;
  const customerDirectoryEnabled = enabledModules.includes("customers");
  const customerSearchQuery = customerQuery.trim();
  const customerSearchActive = customerSearchQuery.length >= 2;
  const totals = useMemo(() => calculateCartTotals(cart, discount, taxRate), [cart, discount, taxRate]);
  const cashTenderOptions = useMemo(() => getCashTenderOptions(totals.total), [totals.total]);
  const cashReceived = method === "cash" && cashMode === "custom" ? Number(amountReceived || totals.total) : totals.total;
  const change = method === "cash" ? Math.max(0, cashReceived - totals.total) : 0;
  const printerLabel = printerSettings.printerType === "escpos_serial" ? "ESC/POS thermal" : "Browser print";
  const matchingPaymentAccounts = useMemo(() => {
    if (method === "cash" || method === "split") {
      return [];
    }
    return paymentAccounts.filter((account) => account.method === method && account.isActive);
  }, [method, paymentAccounts]);
  const selectedPaymentAccount =
    matchingPaymentAccounts.find((account) => account.id === selectedPaymentAccountId) ??
    matchingPaymentAccounts.find((account) => account.isDefault) ??
    matchingPaymentAccounts[0];

  useEffect(() => {
    if (!open) {
      return;
    }

    setMethod("cash");
    setCashMode("exact");
    setAmountReceived("");
    setReference("");
    setStatus("");
    setIsCompleting(false);
    setReceiptOptionsOpen(false);
    setSelectedPaymentAccountId("");
    setTerminalCustomers([]);
    setSelectedCustomer(null);
    setCustomerQuery("");
    setCustomerLookupNote("");
    setCustomersLoading(false);
    completionInFlightRef.current = false;
    const saved = getReceiptSettings(receiptStoreId);
    const nextSettings = {
      ...saved,
      printerType:
        saved.printerType === "browser" && enabledModules.includes("browser_print")
          ? "browser"
          : enabledModules.includes("escpos_print")
            ? "escpos_serial"
            : "browser"
    } as PrinterSettings;
    setPrinterSettings(nextSettings);
  }, [enabledModules, open, receiptStoreId]);

  useEffect(() => {
    if (!open) {
      return;
    }

    const storeId = activeClient?.storeId;
    const terminalSession = getCashierTerminalSession(storeId);
    if (!isSupabaseConfigured || !isSupabaseUuid(storeId) || !terminalSession?.token) {
      setPaymentAccounts([]);
      setPaymentAccountNote("");
      setPaymentAccountsLoading(false);
      return;
    }

    let cancelled = false;
    setPaymentAccountsLoading(true);
    setPaymentAccountNote("");
    void listTerminalPaymentAccounts(storeId, terminalSession.token)
      .then((result) => {
        if (cancelled) {
          return;
        }
        setPaymentAccounts(result.paymentAccounts ?? []);
        setPaymentAccountNote(result.error ?? result.skippedReason ?? "");
      })
      .catch(() => {
        if (!cancelled) {
          setPaymentAccounts([]);
          setPaymentAccountNote("Could not load merchant payment accounts. You can still confirm a manually verified payment.");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setPaymentAccountsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activeClient?.storeId, open]);

  useEffect(() => {
    if (!open || !customerDirectoryEnabled || selectedCustomer) {
      setTerminalCustomers([]);
      setCustomersLoading(false);
      return;
    }

    const storeId = activeClient?.storeId;
    const terminalSession = getCashierTerminalSession(storeId);
    if (!isSupabaseConfigured || !isSupabaseUuid(storeId) || !terminalSession?.token) {
      setTerminalCustomers([]);
      setCustomersLoading(false);
      setCustomerLookupNote("Customer lookup is available on a registered live terminal.");
      return;
    }
    if (!customerSearchActive) {
      setTerminalCustomers([]);
      setCustomersLoading(false);
      setCustomerLookupNote("");
      return;
    }

    let cancelled = false;
    setCustomersLoading(true);
    setCustomerLookupNote("");
    const timer = window.setTimeout(() => {
      void listTerminalCustomers(storeId, terminalSession.token, customerSearchQuery)
        .then((result) => {
          if (cancelled) {
            return;
          }
          setTerminalCustomers(result.customers ?? []);
          setCustomerLookupNote(result.error ?? result.skippedReason ?? "");
        })
        .catch(() => {
          if (!cancelled) {
            setTerminalCustomers([]);
            setCustomerLookupNote("Could not look up customers right now.");
          }
        })
        .finally(() => {
          if (!cancelled) {
            setCustomersLoading(false);
          }
        });
    }, 220);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeClient?.storeId, customerDirectoryEnabled, customerSearchActive, customerSearchQuery, open, selectedCustomer]);

  useEffect(() => {
    if (method === "cash" || method === "split") {
      setSelectedPaymentAccountId("");
      return;
    }

    setSelectedPaymentAccountId((current) => {
      if (matchingPaymentAccounts.some((account) => account.id === current)) {
        return current;
      }
      return matchingPaymentAccounts.find((account) => account.isDefault)?.id ?? matchingPaymentAccounts[0]?.id ?? "";
    });
  }, [matchingPaymentAccounts, method]);

  const updatePrinterSettings = (nextValues: Partial<PrinterSettings>) => {
    setPrinterSettings((current) => {
      const next = { ...current, ...nextValues };
      saveReceiptSettings(receiptStoreId, next);
      return next;
    });
  };

  const copyPaymentPayload = async () => {
    if (!selectedPaymentAccount?.qrPayload) {
      return;
    }

    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard is unavailable.");
      }
      await navigator.clipboard.writeText(selectedPaymentAccount.qrPayload);
      setStatus(`${selectedPaymentAccount.label} payment payload copied.`);
    } catch {
      setStatus("Could not copy the payment payload on this device.");
    }
  };

  // Payment-context shortcuts: F2 exact cash, F9 / Ctrl+Enter confirm,
  // Esc close. Exact cash is already the default on open, so the fast
  // exact-cash flow is F9 (open) then F9 (confirm). completePayment is
  // defined below the closed-modal early return, so the confirm handler
  // goes through a ref that is refreshed on every open render.
  const completePaymentRef = useRef<() => void>(() => undefined);
  useCashierShortcuts({
    enabled: open,
    context: "payment",
    handlers: {
      "exact-cash": () => {
        if (!isCompleting) {
          setMethod("cash");
          setCashMode("exact");
          setAmountReceived("");
          setStatus("");
        }
      },
      "confirm-payment": () => completePaymentRef.current(),
      "close-payment": () => {
        if (!isCompleting) {
          onClose();
        }
      }
    }
  });

  if (!open) {
    return null;
  }

  const completePayment = async () => {
    if (completionInFlightRef.current || isCompleting || cart.length === 0) {
      return;
    }

    if (method === "cash" && (!Number.isFinite(cashReceived) || cashReceived < totals.total)) {
      setStatus("Cash received is less than the sale total.");
      return;
    }

    if (method !== "cash" && method !== "split" && selectedPaymentAccountId && !selectedPaymentAccount) {
      setStatus("The selected merchant account is no longer available. Choose the payment method again.");
      return;
    }

    const saleCart = cart.map((item) => ({ ...item }));
    const saleTotals = { ...totals };
    if (!canCompleteSale(saleCart)) {
      setStatus("Stock changed before checkout. Review the cart and try again.");
      return;
    }

    const createdAt = new Date().toISOString();
    const terminalSession = getCashierTerminalSession(activeClient?.storeId);
    const requiresCashShift = Boolean(
      sessionRole === "client" &&
        isSupabaseConfigured &&
        activeClient?.storeId &&
        isSupabaseUuid(activeClient.storeId)
    );

    if (requiresCashShift && !terminalSession?.activeShiftId) {
      setStatus("Open a cash shift before completing a cashier sale.");
      return;
    }

    // Preserve the browser's print permission gesture before the held-order lookup awaits IndexedDB or Supabase.
    const shouldBrowserPrint = printerSettings.printerType === "browser" && enabledModules.includes("browser_print");
    const shouldUseSerialPrinter = printerSettings.printerType === "escpos_serial" && enabledModules.includes("escpos_print");
    const browserReceiptWindow = shouldBrowserPrint ? openBrowserReceiptWindow() : null;
    const serialPortRequest = shouldUseSerialPrinter ? requestEscPosSerialPort() : null;
    if (serialPortRequest) void serialPortRequest.catch(() => undefined);

    completionInFlightRef.current = true;

    setIsCompleting(true);
    setStatus("Preparing checkout...");
    let checkoutOpenOrderId: string | undefined;
    let checkoutOpenOrder: OpenOrder | undefined;
    if (activeOrderId && enabledModules.includes("open_orders")) {
      try {
        const heldOrders = await getQueuedOpenOrders(receiptStoreId);
        const heldOrder = heldOrders.find((order) => order.id === activeOrderId || order.localId === activeOrderId);
        if (!heldOrder) {
          browserReceiptWindow?.close();
          completionInFlightRef.current = false;
          setIsCompleting(false);
          setStatus("This held order is no longer available. Reopen it from Held orders.");
          return;
        }
        const heldTotals = calculateCartTotals(saleCart, saleTotals.discount, taxRate);
        const access = sessionRole === "shop_owner"
          ? { ownerAccess: true }
          : { terminalToken: terminalSession?.token };
        const savedOrder = await saveOpenOrder({
          ...heldOrder,
          items: saleCart,
          subtotal: heldTotals.subtotal,
          discount: heldTotals.discount,
          tax: heldTotals.tax,
          total: heldTotals.total,
          branchId: terminalSession?.branchId ?? activeBranch?.id ?? heldOrder.branchId
        }, access);
        if (savedOrder.error && isSupabaseConfigured && navigator.onLine && isSupabaseUuid(receiptStoreId)) {
          browserReceiptWindow?.close();
          completionInFlightRef.current = false;
          setIsCompleting(false);
          setStatus(`Held order could not be saved before payment: ${savedOrder.error}`);
          return;
        }
        checkoutOpenOrderId = savedOrder.order.syncStatus === "synced"
          ? savedOrder.order.id
          : savedOrder.order.localId;
        checkoutOpenOrder = savedOrder.order;
      } catch (error) {
        browserReceiptWindow?.close();
        completionInFlightRef.current = false;
        setIsCompleting(false);
        setStatus(error instanceof Error ? error.message : "Held order could not be prepared for checkout.");
        return;
      }
    }

    const localId = crypto.randomUUID();
    const transaction: POSTransaction = {
      localId,
      storeId: activeClient?.storeId ?? activeClientId,
      storeName,
      transactionNumber: `POS-${Date.now().toString().slice(-10)}-${localId.slice(0, 6).toUpperCase()}`,
      cashierName,
      customerId: selectedCustomer?.id,
      customerName: selectedCustomer?.name,
      customerPhone: selectedCustomer?.phone,
      openOrderId: checkoutOpenOrderId,
      cashierMemberId: terminalSession?.cashierId,
      cashShiftId: terminalSession?.activeShiftId,
      branchId: terminalSession?.branchId ?? activeBranch?.id,
      branchName: terminalSession?.branchName ?? activeBranch?.name,
      createdAt,
      items: saleCart,
      totals: saleTotals,
      payments: [
        {
          method,
          amount: saleTotals.total,
          reference: reference.trim() || undefined,
          paymentAccountId: method === "cash" ? undefined : selectedPaymentAccount?.id,
          paymentAccountLabel: method === "cash" ? undefined : selectedPaymentAccount?.label,
          receivedAmount: method === "cash" ? cashReceived : undefined,
          changeAmount: method === "cash" ? change : undefined
        }
      ],
      syncStatus: "queued" as const
    };

    setStatus("Saving sale...");

    let saleSaved = false;
    try {
      await queueTransaction(transaction);
      const saleEntries = completeSale(createdAt, saleCart, transaction.localId, saleTotals.discount);
      if (!saleEntries.length) {
        await deleteTransaction(transaction.localId);
        browserReceiptWindow?.close();
        setStatus("Stock changed before checkout. Review the cart and try again.");
        return;
      }

      saleSaved = true;
      let orderArchiveWarning = "";
      if (checkoutOpenOrder) {
        try {
          await markOpenOrderCheckoutPending(checkoutOpenOrder, transaction.localId);
        } catch {
          orderArchiveWarning = "The held order could not be archived on this device.";
        }
      }
      clearCart();
      window.dispatchEvent(new Event("nexamint:cash-shift-refresh"));

      // The durable queue is always written first. Online terminals then make an
      // immediate best-effort sync without delaying a receipt or the next sale.
      if (
        isSupabaseConfigured &&
        !forceOffline &&
        typeof navigator !== "undefined" &&
        navigator.onLine &&
        isSupabaseUuid(transaction.storeId)
      ) {
        void syncQueuedTransactions(transaction.storeId).catch(() => undefined);
      }

      let printMessage = `Sale saved.${orderArchiveWarning ? ` ${orderArchiveWarning}` : ""}`;
      if (shouldUseSerialPrinter) {
        const port = await serialPortRequest;
        if (!port) {
          throw new Error("Thermal printer connection was not started.");
        }
        await printEscPosSerialReceipt(transaction, printerSettings, port);
        printMessage = "Sale saved and sent to thermal printer.";
      } else if (shouldBrowserPrint && browserReceiptWindow) {
        printBrowserReceipt(transaction, printerSettings, browserReceiptWindow);
        printMessage = "Sale saved and opened the receipt.";
      } else if (shouldBrowserPrint) {
        printMessage = "Sale saved. Browser blocked the receipt window.";
      }
      setStatus(printMessage);
    } catch (error) {
      browserReceiptWindow?.close();
      const message = error instanceof Error ? error.message : "Receipt print failed.";
      setStatus(saleSaved ? `Sale saved. Receipt could not print: ${message}` : `Sale was not completed. ${message}`);
      return;
    } finally {
      completionInFlightRef.current = false;
      setIsCompleting(false);
    }

    window.setTimeout(() => {
      setStatus("");
      onClose();
    }, 1800);
  };

  completePaymentRef.current = () => void completePayment();

  return (
    <div className="modal-backdrop">
      <section className="payment-modal" role="dialog" aria-modal="true" aria-label="Payment">
        <header>
          <div>
            <strong>Payment</strong>
            <span>{formatMoney(totals.total)}</span>
            {totals.roundingAdjustment !== 0 && (
              <small>
                Includes {totals.roundingAdjustment > 0 ? "+" : ""}
                {totals.roundingAdjustment.toFixed(2)} whole-kyat rounding
              </small>
            )}
          </div>
          <button type="button" onClick={onClose} title="Close (Esc)" disabled={isCompleting}>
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
                onClick={() => {
                  setMethod(item.id);
                  setReference("");
                  setStatus("");
                }}
                disabled={isCompleting}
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
                    disabled={isCompleting}
                  >
                    <span>
                      {isExact ? "Exact" : "Received"}
                      {isExact && <kbd aria-hidden="true">F2</kbd>}
                    </span>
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
                disabled={isCompleting}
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
          <section className="wallet-payment-panel" aria-label="Digital payment confirmation">
            {paymentAccountsLoading && <p className="wallet-payment-note">Loading this terminal's merchant accounts...</p>}
            {!paymentAccountsLoading && matchingPaymentAccounts.length > 1 && (
              <label className="field-block compact">
                Merchant account
                <select
                  value={selectedPaymentAccount?.id ?? ""}
                  onChange={(event) => setSelectedPaymentAccountId(event.target.value)}
                  disabled={isCompleting}
                >
                  {matchingPaymentAccounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.label}{account.branchId ? " - This branch" : " - All branches"}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {selectedPaymentAccount && (
              <div className="wallet-account-summary">
                <div>
                  <strong>{selectedPaymentAccount.label}</strong>
                  <span>{selectedPaymentAccount.accountReference ?? "Merchant account configured for this shop."}</span>
                </div>
                {selectedPaymentAccount.qrPayload && (
                  <button type="button" onClick={() => void copyPaymentPayload()} disabled={isCompleting} title="Copy payment payload">
                    <Copy size={16} />
                    Copy code
                  </button>
                )}
              </div>
            )}
            {!paymentAccountsLoading && !selectedPaymentAccount && (
              <p className="wallet-payment-note">No configured merchant account for this method. An owner can add one in Shop settings.</p>
            )}
            {paymentAccountNote && <p className="wallet-payment-note">{paymentAccountNote}</p>}
            <label className="field-block qr-confirm">
              Reference number
              <input
                value={reference}
                onChange={(event) => setReference(event.target.value)}
                placeholder="Optional customer reference"
                disabled={isCompleting}
              />
              <span>Confirm only after the payment is successful in the merchant wallet or bank app.</span>
            </label>
          </section>
        )}

        {customerDirectoryEnabled && (
          <section className="customer-assignment" aria-label="Customer receipt attribution">
            <div className="customer-assignment-heading">
              <div>
                <UserRound size={18} />
                <div>
                  <strong>Customer</strong>
                  <span>Optional. This appears on the receipt and purchase history.</span>
                </div>
              </div>
              {selectedCustomer && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedCustomer(null);
                    setCustomerQuery("");
                    setCustomerLookupNote("");
                  }}
                  disabled={isCompleting}
                >
                  Clear
                </button>
              )}
            </div>

            {selectedCustomer ? (
              <div className="selected-customer">
                <div>
                  <strong>{selectedCustomer.name}</strong>
                  <span>{selectedCustomer.phone ?? "No phone number"}</span>
                </div>
              </div>
            ) : (
              <>
                <label className="customer-lookup-field">
                  <span>Find saved customer</span>
                  <input
                    value={customerQuery}
                    onChange={(event) => setCustomerQuery(event.target.value)}
                    placeholder="Search by name or phone"
                    autoComplete="off"
                    disabled={isCompleting}
                  />
                </label>
                {customersLoading && <p className="customer-lookup-note">Finding customers...</p>}
                {!customersLoading && terminalCustomers.length > 0 && (
                  <div className="customer-lookup-results">
                    {terminalCustomers.map((customer) => (
                      <button
                        key={customer.id}
                        type="button"
                        onClick={() => {
                          setSelectedCustomer(customer);
                          setTerminalCustomers([]);
                          setCustomerQuery("");
                          setCustomerLookupNote("");
                        }}
                        disabled={isCompleting}
                      >
                        <strong>{customer.name}</strong>
                        <span>{customer.phone ?? "No phone number"}</span>
                      </button>
                    ))}
                  </div>
                )}
                {!customersLoading && customerSearchActive && !terminalCustomers.length && !customerLookupNote && (
                  <p className="customer-lookup-note">No saved customer matches that name or phone number.</p>
                )}
                {customerLookupNote && <p className="customer-lookup-note">{customerLookupNote}</p>}
              </>
            )}
          </section>
        )}

        <section className={`printer-box ${receiptOptionsOpen ? "is-expanded" : ""}`}>
          <div className="printer-box-summary">
            <div>
              <Printer size={18} />
              <div>
                <strong>Receipt</strong>
                <span>{printerLabel} · {printerSettings.paperWidth}</span>
              </div>
            </div>
            <button
              type="button"
              className="receipt-settings-toggle"
              aria-label="Receipt settings"
              aria-expanded={receiptOptionsOpen}
              title="Receipt settings"
              onClick={() => setReceiptOptionsOpen((isOpen) => !isOpen)}
              disabled={isCompleting}
            >
              <Settings2 size={18} />
            </button>
          </div>
          {receiptOptionsOpen && (
            <div className="receipt-options">
              <label>
                Printer
                <select
                  value={printerSettings.printerType}
                  onChange={(event) =>
                    updatePrinterSettings({ printerType: event.target.value as PrinterSettings["printerType"] })
                  }
                  disabled={isCompleting}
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
                    updatePrinterSettings({ paperWidth: event.target.value as PrinterSettings["paperWidth"] })
                  }
                  disabled={isCompleting}
                >
                  <option value="58mm">58mm</option>
                  <option value="80mm">80mm</option>
                </select>
              </label>
              <label className="receipt-footer-field">
                Footer
                <input
                  value={printerSettings.receiptFooter}
                  onChange={(event) => updatePrinterSettings({ receiptFooter: event.target.value.slice(0, 180) })}
                  placeholder="Thank you. Please come again."
                  disabled={isCompleting}
                />
              </label>
            </div>
          )}
        </section>

        <button
          className="complete-payment"
          type="button"
          onClick={() => void completePayment()}
          disabled={isCompleting}
          title="Confirm payment (F9)"
        >
          {isCompleting ? "Saving sale..." : method === "cash" ? "Confirm cash sale + print" : "Confirm payment + print"}
          {!isCompleting && <kbd aria-hidden="true">F9</kbd>}
        </button>
        {status && <p className="payment-status">{status}</p>}
      </section>
    </div>
  );
}
