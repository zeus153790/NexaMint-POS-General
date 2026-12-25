import { useEffect, useMemo, useRef, useState } from "react";
import { Banknote, BookOpenCheck, Copy, CreditCard, Layers3, Plus, Printer, QrCode, Settings2, Trash2, UserRound, WalletCards, X } from "lucide-react";
import { useCashierShortcuts } from "../hooks/useCashierShortcuts";
import { listStoreCustomers, listTerminalCustomers } from "../services/customerService";
import { deleteTransaction, getQueuedOpenOrders, queueCatalogOperation, queueTransaction } from "../services/offlineQueue";
import { recordCustomerRepayment, recordTerminalCustomerRepayment } from "../services/khaataService";
import { creditAvailable, validateCreditTender, validateLedgerPayment } from "../utils/khaata";
import { repriceCart } from "../utils/pricing";
import { listCustomerProductPrices, listTerminalCustomerPrices } from "../services/tradeService";
import { markOpenOrderCheckoutPending, saveOpenOrder } from "../services/openOrderService";
import { defaultPrinterSettings, getReceiptSettings, saveReceiptSettings } from "../services/receiptSettings";
import {
  openBrowserReceiptWindow,
  printBrowserReceipt,
  printEscPosSerialReceipt,
  requestEscPosSerialPort
} from "../services/receiptPrinter";
import { isSupabaseUuid } from "../services/catalogService";
import { listStorePaymentAccounts, listTerminalPaymentAccounts } from "../services/myanmarRetailService";
import { getActiveOwnerCashShift, type OwnerCashShift } from "../services/cashShiftService";
import { isSupabaseConfigured } from "../services/supabase";
import { syncQueuedTransactions } from "../services/syncService";
import { getCashierTerminalSession } from "../services/terminalSession";
import { saveLastReceipt } from "../services/lastReceipt";
import { calculateCartTotals, usePOSStore } from "../stores/posStore";
import type { OpenOrder, PaymentMethod, PaymentRecord, POSTransaction, PrinterSettings, StorePaymentAccount, TerminalCustomer } from "../types/pos";
import { formatMoney } from "../utils/currency";
import { ProgressButton, RollingMoney, SheetHandle, SuccessCheck, useSheetDetent } from "./motion";
import {
  buildSplitPayments,
  remainingForTender,
  validateSplitTenders,
  type SplitTenderInput,
  type TenderMethod
} from "../utils/splitPayment";
import { walletQrPayload } from "../utils/emvQr";
import { qrSvg } from "../utils/qrCode";
import { discountApprovalCovers, manualApprovalCovers } from "../services/discountApprovalService";
import { manualCartTotal } from "../utils/manualItem";
import { useT } from "../i18n/language";
import { isPrimaryPaymentMethod } from "../utils/navGroups";

interface WalletQrViewProps {
  label: string;
  storedPayload: string;
  amount: number;
  onExpand?: () => void;
}

/**
 * Customer-facing wallet QR: EMV/MMQR payloads carry the amount inside
 * the code; other payloads render as stored with the amount in large
 * type for manual entry. Tap expands to full screen for scanning.
 */
function WalletQrView({ label, storedPayload, amount, onExpand }: WalletQrViewProps) {
  const t = useT();
  const { payload, amountEmbedded } = walletQrPayload(storedPayload, amount);
  let svg = "";
  try {
    svg = qrSvg(payload, { margin: 2 });
  } catch {
    svg = "";
  }
  if (!svg) {
    return <p className="wallet-payment-note">{t("pay.qrTooLarge")}</p>;
  }
  return (
    <div className="wallet-qr">
      <strong>{t("pay.scanToPay", { amount: formatMoney(amount) })}</strong>
      <button
        type="button"
        className="wallet-qr-image"
        onClick={onExpand}
        title={t("pay.showQrFullScreen")}
        aria-label={t("pay.showQrFullScreen")}
        dangerouslySetInnerHTML={{ __html: svg }}
      />
      <span>{label}</span>
      <small>
        {amountEmbedded
          ? t("pay.qrAmountIncluded")
          : t("pay.qrEnterAmount", { amount: formatMoney(amount) })}
      </small>
    </div>
  );
}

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
  { id: "bank_transfer", label: "Bank", icon: CreditCard },
  { id: "credit", label: "Credit", icon: BookOpenCheck },
  { id: "split", label: "Split", icon: Layers3 }
];

const tenderMethods = paymentMethods.filter(
  (item): item is { id: TenderMethod; label: string; icon: typeof Banknote } => item.id !== "split"
);

const MAX_SPLIT_TENDERS = 6;

interface SplitTenderRow {
  id: string;
  method: TenderMethod;
  amount: string;
  reference: string;
}

function defaultSplitTenders(): SplitTenderRow[] {
  return [
    { id: crypto.randomUUID(), method: "cash", amount: "", reference: "" },
    { id: crypto.randomUUID(), method: "kbzpay", amount: "", reference: "" }
  ];
}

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
  const t = useT();
  const sheet = useSheetDetent();
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [cashMode, setCashMode] = useState<"exact" | "custom">("exact");
  const [amountReceived, setAmountReceived] = useState("");
  const [reference, setReference] = useState("");
  const [splitTenders, setSplitTenders] = useState<SplitTenderRow[]>(defaultSplitTenders);
  const [status, setStatus] = useState("");
  const [paymentSucceeded, setPaymentSucceeded] = useState(false);
  // Set when the sale saved but printing failed/blocked: the modal stays
  // open with a retry button instead of closing on a dead end. The same
  // payload is persisted as the last receipt, so reprint also works from
  // the Sell screen / offline queue after closing this modal.
  const [printRetryTransaction, setPrintRetryTransaction] = useState<POSTransaction | null>(null);
  const [isCompleting, setIsCompleting] = useState(false);
  const [receiptOptionsOpen, setReceiptOptionsOpen] = useState(false);
  // Customer assignment is progressive disclosure: a collapsed row until
  // tapped (or a customer is already selected for khaata/wholesale).
  const [customerOpen, setCustomerOpen] = useState(false);
  const [paymentAccounts, setPaymentAccounts] = useState<StorePaymentAccount[]>([]);
  const [selectedPaymentAccountId, setSelectedPaymentAccountId] = useState("");
  const [paymentAccountNote, setPaymentAccountNote] = useState("");
  const [paymentAccountsLoading, setPaymentAccountsLoading] = useState(false);
  const [qrOverlay, setQrOverlay] = useState<{ label: string; storedPayload: string; amount: number } | null>(null);
  const [terminalCustomers, setTerminalCustomers] = useState<TerminalCustomer[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<TerminalCustomer | null>(null);
  const [customerQuery, setCustomerQuery] = useState("");
  const [customerLookupNote, setCustomerLookupNote] = useState("");
  const [customersLoading, setCustomersLoading] = useState(false);
  const [repaymentAmount, setRepaymentAmount] = useState("");
  const [repaymentNote, setRepaymentNote] = useState("");
  const [customerOverrides, setCustomerOverrides] = useState<Map<string, number>>(new Map());
  // State updates are asynchronous; this closes the tiny gap between two rapid clicks.
  const completionInFlightRef = useRef(false);
  const [printerSettings, setPrinterSettings] = useState<PrinterSettings>(defaultPrinterSettings);
  const cart = usePOSStore((state) => state.cart);
  const products = usePOSStore((state) => state.products);
  const storePriceTier = usePOSStore((state) => state.priceTier);
  const discount = usePOSStore((state) => state.discount);
  const discountApproval = usePOSStore((state) => state.discountApproval);
  const manualApproval = usePOSStore((state) => state.manualApproval);
  const [ownerShift, setOwnerShift] = useState<OwnerCashShift>();
  const [ownerShiftUnavailable, setOwnerShiftUnavailable] = useState(false);
  const expiryOverrideProductIds = usePOSStore((state) => state.expiryOverrideProductIds);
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
  const effectiveTier = selectedCustomer?.priceTier === "wholesale" ? "wholesale" : storePriceTier;
  const effectiveCart = useMemo(
    () => repriceCart(cart, products, effectiveTier, customerOverrides),
    [cart, products, effectiveTier, customerOverrides]
  );
  const totals = useMemo(
    () => calculateCartTotals(effectiveCart, discount, taxRate),
    [effectiveCart, discount, taxRate]
  );
  const cashTenderOptions = useMemo(() => getCashTenderOptions(totals.total), [totals.total]);
  const cashReceived = method === "cash" && cashMode === "custom" ? Number(amountReceived || totals.total) : totals.total;
  const change = method === "cash" ? Math.max(0, cashReceived - totals.total) : 0;
  const printerLabel = printerSettings.printerType === "escpos_serial" ? t("pay.thermalPrint") : t("pay.browserPrint");
  const matchingPaymentAccounts = useMemo(() => {
    if (method === "cash" || method === "split" || method === "credit") {
      return [];
    }
    return paymentAccounts.filter((account) => account.method === method && account.isActive);
  }, [method, paymentAccounts]);
  const selectedPaymentAccount =
    matchingPaymentAccounts.find((account) => account.id === selectedPaymentAccountId) ??
    matchingPaymentAccounts.find((account) => account.isDefault) ??
    matchingPaymentAccounts[0];
  // Split wallet rows take the shop's default account for their method,
  // the same fallback the single-wallet flow uses, so wallet
  // reconciliation still sees split tenders. No per-row account picker.
  const accountForMethod = (tenderMethod: TenderMethod) => {
    if (tenderMethod === "cash" || tenderMethod === "credit") {
      return undefined;
    }
    const accounts = paymentAccounts.filter((account) => account.method === tenderMethod && account.isActive);
    return accounts.find((account) => account.isDefault) ?? accounts[0];
  };
  const splitTenderInputs: SplitTenderInput[] = splitTenders.map((row) => {
    const account = accountForMethod(row.method);
    return {
      method: row.method,
      amount: row.amount,
      reference: row.reference,
      paymentAccountId: account?.id,
      paymentAccountLabel: account?.label
    };
  });
  const splitValidation = validateSplitTenders(splitTenderInputs, totals.total);
  const creditEnabled = Boolean(selectedCustomer?.creditEnabled);
  const visiblePaymentMethods = paymentMethods.filter((item) => item.id !== "credit" || creditEnabled);
  const visibleTenderMethods = tenderMethods.filter((item) => item.id !== "credit" || creditEnabled);
  const paymentMethodLabel = (id: PaymentMethod) => {
    if (id === "cash") return t("pay.cash");
    if (id === "credit") return t("pay.credit");
    if (id === "bank_transfer") return t("pay.bank");
    if (id === "split") return t("pay.split");
    return paymentMethods.find((item) => item.id === id)?.label ?? id;
  };

  useEffect(() => {
    if (!open) {
      return;
    }

    setMethod("cash");
    setCashMode("exact");
    setAmountReceived("");
    setReference("");
    setSplitTenders(defaultSplitTenders());
    setStatus("");
    setPrintRetryTransaction(null);
    setIsCompleting(false);
    setReceiptOptionsOpen(false);
    setCustomerOpen(false);
    setSelectedPaymentAccountId("");
    setQrOverlay(null);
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
    const isOwner = sessionRole === "shop_owner";
    if (!isSupabaseConfigured || !isSupabaseUuid(storeId) || (!isOwner && !terminalSession?.token)) {
      setPaymentAccounts([]);
      setPaymentAccountNote("");
      setPaymentAccountsLoading(false);
      return;
    }

    let cancelled = false;
    setPaymentAccountsLoading(true);
    setPaymentAccountNote("");
    void (isOwner
      ? listStorePaymentAccounts(storeId, activeBranch?.id)
      : listTerminalPaymentAccounts(storeId, terminalSession!.token))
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
          setPaymentAccountNote(t("pay.merchantAccountsLoadFailed"));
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
  }, [activeBranch?.id, activeClient?.storeId, open, sessionRole]);

  // Owner selling (Batch C): load the owner's open shift for this branch.
  useEffect(() => {
    if (!open || sessionRole !== "shop_owner") {
      setOwnerShift(undefined);
      setOwnerShiftUnavailable(false);
      return;
    }
    const storeId = activeClient?.storeId;
    if (!isSupabaseConfigured || !isSupabaseUuid(storeId)) return;
    let cancelled = false;
    void getActiveOwnerCashShift(storeId, activeBranch?.id).then((result) => {
      if (cancelled) return;
      setOwnerShiftUnavailable(Boolean("unavailable" in result && result.unavailable));
      setOwnerShift(result.shift);
    });
    return () => {
      cancelled = true;
    };
  }, [activeBranch?.id, activeClient?.storeId, open, sessionRole]);

  useEffect(() => {
    if (!open || !selectedCustomer) {
      setCustomerOverrides(new Map());
      return;
    }
    const storeId = activeClient?.storeId ?? "";
    const terminal = getCashierTerminalSession(storeId);
    let cancelled = false;
    if (sessionRole === "shop_owner") {
      void listCustomerProductPrices(storeId, selectedCustomer.id).then((result) => {
        if (!cancelled && result.data) setCustomerOverrides(result.data);
      });
    } else {
      if (!terminal) return;
      void listTerminalCustomerPrices(storeId, terminal.token, selectedCustomer.id).then((prices) => {
        if (!cancelled) setCustomerOverrides(prices);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [open, selectedCustomer, activeClient?.storeId, sessionRole]);

  useEffect(() => {
    if (!open || !customerDirectoryEnabled || selectedCustomer) {
      setTerminalCustomers([]);
      setCustomersLoading(false);
      return;
    }

    const storeId = activeClient?.storeId;
    const terminalSession = getCashierTerminalSession(storeId);
    const isOwner = sessionRole === "shop_owner";
    if (!isSupabaseConfigured || !isSupabaseUuid(storeId) || (!isOwner && !terminalSession?.token)) {
      setTerminalCustomers([]);
      setCustomersLoading(false);
      setCustomerLookupNote(t("pay.customerLookupLiveOnly"));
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
      void (isOwner
        ? listStoreCustomers(storeId, { search: customerSearchQuery })
        : listTerminalCustomers(storeId, terminalSession!.token, customerSearchQuery))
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
            setCustomerLookupNote(t("pay.customerLookupFailed"));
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
  }, [activeClient?.storeId, customerDirectoryEnabled, customerSearchActive, customerSearchQuery, open, selectedCustomer, sessionRole]);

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
      setStatus(t("pay.payloadCopied", { label: selectedPaymentAccount.label }));
    } catch {
      setStatus(t("pay.payloadCopyFailed"));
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
      setStatus(t("pay.cashLessThanTotal"));
      return;
    }

    if (method !== "cash" && method !== "split" && method !== "credit" && selectedPaymentAccountId && !selectedPaymentAccount) {
      setStatus(t("pay.merchantAccountGone"));
      return;
    }

    if (method === "split" && !splitValidation.ok) {
      const excess = splitValidation.tenderedTotal - totals.total;
      setStatus(
        splitValidation.error === "too-few-tenders"
          ? t("pay.splitTooFew")
          : splitValidation.error === "multiple-cash"
            ? t("pay.splitMultipleCash")
            : splitValidation.error === "invalid-amount"
              ? t("pay.splitInvalidAmount")
              : splitValidation.error === "under-total"
                ? t("pay.splitUnder", { amount: formatMoney(splitValidation.remaining) })
                : t("pay.splitOver", { amount: formatMoney(Math.max(0, excess)) })
      );
      return;
    }

    const creditAmount =
      method === "credit"
        ? totals.total
        : method === "split"
          ? splitTenderInputs
              .filter((row) => row.method === "credit")
              .reduce((sum, row) => sum + (Number(row.amount) || 0), 0)
          : 0;
    if (creditAmount > 0) {
      const creditCheck = validateCreditTender({ amount: creditAmount, customer: selectedCustomer });
      if (!creditCheck.ok) {
        setStatus(
          creditCheck.error === "no-customer"
            ? t("pay.creditNeedsCustomer")
            : creditCheck.error === "not-enabled"
              ? t("pay.creditNotEnabled")
              : t("pay.creditOverLimit", { amount: formatMoney(creditCheck.available) })
        );
        return;
      }
    }

    const saleCart = effectiveCart.map((item) => ({ ...item }));
    const saleTotals = { ...totals };
    if (!canCompleteSale(saleCart)) {
      setStatus(t("pay.stockChanged"));
      return;
    }

    const createdAt = new Date().toISOString();
    const terminalSession = getCashierTerminalSession(activeClient?.storeId);
    // A non-manager cashier discount without a live manager approval would
    // be rejected by the server on sync; stop here with a clear message
    // instead of queueing a sale that can never settle.
    const needsDiscountApproval = Boolean(
      sessionRole === "client" &&
        isSupabaseConfigured &&
        activeClient?.storeId &&
        isSupabaseUuid(activeClient.storeId) &&
        terminalSession?.cashierRole !== "manager"
    );
    if (needsDiscountApproval && discount > 0 && !discountApprovalCovers(discountApproval, discount)) {
      setStatus(t("cart.discountNeedsApproval"));
      return;
    }
    // Batch C manual-item gate: unapproved manual lines would be
    // rejected by the server on sync; stop here with a clear message.
    const manualTotal = manualCartTotal(saleCart);
    if (needsDiscountApproval && manualTotal > 0 && !manualApprovalCovers(manualApproval, manualTotal)) {
      setStatus(t("cart.manualNeedsApproval"));
      return;
    }
    const requiresCashShift = Boolean(
      sessionRole === "client" &&
        isSupabaseConfigured &&
        activeClient?.storeId &&
        isSupabaseUuid(activeClient.storeId)
    );

    if (requiresCashShift && !terminalSession?.activeShiftId) {
      setStatus(t("pay.openShiftFirst"));
      return;
    }
    const isOwnerSale = Boolean(
      sessionRole === "shop_owner" &&
        isSupabaseConfigured &&
        activeClient?.storeId &&
        isSupabaseUuid(activeClient.storeId)
    );
    if (isOwnerSale && !ownerShift) {
      setStatus(ownerShiftUnavailable ? t("shift.ownerUnavailable") : t("pay.ownerOpenShiftFirst"));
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
    setStatus(t("pay.preparingCheckout"));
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
          setStatus(t("pay.heldOrderGone"));
          return;
        }
        const heldTotals = calculateCartTotals(saleCart, saleTotals.discount, taxRate);
        const access = sessionRole === "shop_owner"
          ? { ownerAccess: true }
          : { terminalToken: terminalSession?.token };
        const savedOrder = await saveOpenOrder({
          ...heldOrder,
          customerId: selectedCustomer?.id ?? heldOrder.customerId,
          priceTier: effectiveTier,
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
          setStatus(t("pay.heldOrderSaveFailed", { message: savedOrder.error }));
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
        setStatus(error instanceof Error ? error.message : t("pay.heldOrderPrepareFailed"));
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
      cashierMemberId: isOwnerSale ? undefined : terminalSession?.cashierId,
      cashShiftId: isOwnerSale ? ownerShift?.id : terminalSession?.activeShiftId,
      sellerRole: isOwnerSale ? "owner" : "cashier",
      branchId: isOwnerSale ? activeBranch?.id : terminalSession?.branchId ?? activeBranch?.id,
      branchName: terminalSession?.branchName ?? activeBranch?.name,
      branchAddress: activeBranch?.address,
      branchPhone: activeBranch?.phone,
      discountApprovalToken:
        discount > 0 && discountApprovalCovers(discountApproval, discount)
          ? discountApproval?.token
          : undefined,
      discountApprovedBy:
        discount > 0 && discountApprovalCovers(discountApproval, discount)
          ? discountApproval?.managerName
          : undefined,
      manualApprovalToken:
        manualTotal > 0 && manualApprovalCovers(manualApproval, manualTotal)
          ? manualApproval?.token
          : undefined,
      manualApprovedBy:
        manualTotal > 0 && manualApprovalCovers(manualApproval, manualTotal)
          ? manualApproval?.managerName
          : undefined,
      expiryOverrideProductIds: expiryOverrideProductIds.length ? expiryOverrideProductIds : undefined,
      priceTier: effectiveTier,
      createdAt,
      items: saleCart,
      totals: saleTotals,
      payments:
        method === "split"
          ? buildSplitPayments(splitTenderInputs, saleTotals.total)
          : [
              {
                method,
                amount: saleTotals.total,
                reference: reference.trim() || undefined,
                paymentAccountId: method === "cash" || method === "credit" ? undefined : selectedPaymentAccount?.id,
                paymentAccountLabel: method === "cash" || method === "credit" ? undefined : selectedPaymentAccount?.label,
                receivedAmount: method === "cash" ? cashReceived : undefined,
                changeAmount: method === "cash" ? change : undefined
              } satisfies PaymentRecord
            ],
      syncStatus: "queued" as const
    };

    setStatus(t("pay.savingSale"));

    let saleSaved = false;
    try {
      await queueTransaction(transaction);
      const saleEntries = completeSale(createdAt, saleCart, transaction.localId, saleTotals.discount);
      if (!saleEntries.length) {
        await deleteTransaction(transaction.localId);
        browserReceiptWindow?.close();
        setStatus(t("pay.stockChanged"));
        return;
      }

      saleSaved = true;
      saveLastReceipt(transaction, printerSettings);
      let orderArchiveWarning = "";
      if (checkoutOpenOrder) {
        try {
          await markOpenOrderCheckoutPending(checkoutOpenOrder, transaction.localId);
        } catch {
          orderArchiveWarning = t("pay.heldOrderArchiveFailed");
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

      let printMessage = `${t("pay.saleSaved")}${orderArchiveWarning ? ` ${orderArchiveWarning}` : ""}`;
      let printFailed = false;
      if (shouldUseSerialPrinter) {
        const port = await serialPortRequest;
        if (!port) {
          throw new Error(t("pay.thermalNotStarted"));
        }
        await printEscPosSerialReceipt(transaction, printerSettings, port);
        printMessage = t("pay.saleSavedThermal");
      } else if (shouldBrowserPrint && browserReceiptWindow) {
        printBrowserReceipt(transaction, printerSettings, browserReceiptWindow);
        printMessage = t("pay.saleSavedReceiptOpened");
      } else if (shouldBrowserPrint) {
        printMessage = t("pay.saleSavedReceiptBlocked");
        printFailed = true;
      }
      setStatus(printMessage); setPaymentSucceeded(true);
      if (printFailed) {
        setPrintRetryTransaction(transaction);
        return;
      }
    } catch (error) {
      browserReceiptWindow?.close();
      const message = error instanceof Error ? error.message : t("pay.printFailed");
      setStatus(saleSaved ? t("pay.saleSavedPrintFailed", { message }) : t("pay.saleNotCompleted", { message }));
      if (saleSaved) {
        // Cash is taken and the sale is queued; keep the modal open so the
        // cashier can retry the receipt instead of losing it.
        setPrintRetryTransaction(transaction);
      }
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

  const retryPrint = async () => {
    if (!printRetryTransaction) {
      return;
    }
    try {
      if (printerSettings.printerType === "escpos_serial" && enabledModules.includes("escpos_print")) {
        const port = await requestEscPosSerialPort();
        await printEscPosSerialReceipt(printRetryTransaction, printerSettings, port);
        setStatus(t("pay.saleSavedThermal"));
      } else {
        // Fresh window from this click gesture; a blocked window throws.
        printBrowserReceipt(printRetryTransaction, printerSettings);
        setStatus(t("pay.saleSavedReceiptOpened"));
      }
      setPrintRetryTransaction(null);
      window.setTimeout(() => {
        setStatus("");
        onClose();
      }, 1800);
    } catch (error) {
      const message = error instanceof Error ? error.message : t("pay.printFailed");
      setStatus(t("pay.saleSavedPrintFailed", { message }));
    }
  };

  completePaymentRef.current = () => void completePayment();

  return (
    <div className="modal-backdrop">
      <section className={`payment-modal bottom-sheet ${sheet.sheetClass}`} role="dialog" aria-modal="true" aria-label={t("pay.title")}>
        <SheetHandle handleProps={sheet.handleProps} />
        <header className="payment-header">
          <div>
            <strong>{t("pay.title")}</strong>
            <span>{formatMoney(totals.total)}</span>
            {totals.roundingAdjustment !== 0 && (
              <small>
                {t("pay.roundingNote", {
                  amount: `${totals.roundingAdjustment > 0 ? "+" : ""}${totals.roundingAdjustment.toFixed(2)}`,
                })}
              </small>
            )}
          </div>
          <button type="button" onClick={onClose} title={`${t("common.close")} (Esc)`} aria-label={t("common.close")} disabled={isCompleting}>
            <X size={18} />
          </button>
        </header>

        <div className="payment-body">
        <div className="payment-methods squish-group">
          {visiblePaymentMethods.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className={`${isPrimaryPaymentMethod(item.id) ? "method-primary" : "method-secondary"}${method === item.id ? " active" : ""}`}
                onClick={() => {
                  setMethod(item.id);
                  setReference("");
                  setStatus("");
                }}
                disabled={isCompleting}
              >
                <Icon size={18} />
                {paymentMethodLabel(item.id)}
              </button>
            );
          })}
        </div>

        {method === "cash" ? (
          <section className="cash-tender-panel" aria-label={t("pay.cash")}>
            <div className="cash-summary">
              <div>
                <span>{t("pay.cashReceived")}</span>
                <strong>{formatMoney(cashReceived)}</strong>
              </div>
              <div>
                <span>{t("pay.change")}</span>
                <strong><RollingMoney value={change} /></strong>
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
                      {isExact ? t("pay.exact") : t("pay.received")}
                      {isExact && <kbd aria-hidden="true">F2</kbd>}
                    </span>
                    <strong>{formatMoney(amount)}</strong>
                  </button>
                );
              })}
            </div>

            <label className="field-block compact">
              {t("pay.customReceived")}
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
                placeholder={t("pay.customReceivedPlaceholder")}
              />
            </label>
          </section>
        ) : method === "split" ? (
          <section className="split-tender-panel" aria-label={t("pay.split")}>
            <p className="split-tender-hint">{t("pay.splitHint")}</p>
            <div className="cash-summary">
              <div>
                <span>{t("pay.tendered")}</span>
                <strong>{formatMoney(splitValidation.tenderedTotal)}</strong>
              </div>
              <div>
                <span>{splitValidation.change > 0 ? t("pay.change") : t("pay.remaining")}</span>
                <strong>
                  {formatMoney(
                    splitValidation.change > 0 ? splitValidation.change : totals.total - splitValidation.tenderedTotal
                  )}
                </strong>
              </div>
            </div>

            {splitTenders.map((row, index) => {
              const account = accountForMethod(row.method);
              const fillAmount = remainingForTender(splitTenderInputs, index, totals.total);
              const anotherCashRow = splitTenders.some((other) => other.id !== row.id && other.method === "cash");
              const updateRow = (next: Partial<SplitTenderRow>) =>
                setSplitTenders((current) =>
                  current.map((currentRow) => (currentRow.id === row.id ? { ...currentRow, ...next } : currentRow))
                );
              return (
                <div className="split-tender-row" key={row.id}>
                  <label className="split-tender-method">
                    {t("pay.tenderMethod")}
                    <select
                      value={row.method}
                      onChange={(event) => updateRow({ method: event.target.value as TenderMethod, reference: "" })}
                      disabled={isCompleting}
                    >
                      {visibleTenderMethods.map((item) => (
                        <option key={item.id} value={item.id} disabled={item.id === "cash" && anotherCashRow}>
                          {paymentMethodLabel(item.id)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="split-tender-amount">
                    {t("pay.tenderAmount")}
                    <input
                      inputMode="numeric"
                      value={row.amount}
                      onChange={(event) => updateRow({ amount: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          void completePayment();
                        }
                      }}
                      placeholder="0"
                      disabled={isCompleting}
                    />
                  </label>
                  <button
                    type="button"
                    className="split-fill-remaining"
                    onClick={() => fillAmount !== null && updateRow({ amount: String(fillAmount) })}
                    disabled={isCompleting || fillAmount === null}
                  >
                    {t("pay.fillRemaining")}
                  </button>
                  <button
                    type="button"
                    className="split-remove-tender"
                    title={t("pay.removeTender")}
                    aria-label={t("pay.removeTender")}
                    onClick={() => setSplitTenders((current) => current.filter((currentRow) => currentRow.id !== row.id))}
                    disabled={isCompleting || splitTenders.length <= 2}
                  >
                    <Trash2 size={16} />
                  </button>
                  {row.method !== "cash" && (
                    <label className="split-tender-reference">
                      {t("pay.referenceNumber")}
                      <input
                        value={row.reference}
                        onChange={(event) => updateRow({ reference: event.target.value })}
                        placeholder={t("pay.referencePlaceholder")}
                        disabled={isCompleting}
                      />
                      {account && <span>{account.label}</span>}
                      {account?.qrPayload && Number(row.amount) > 0 && (
                        <button
                          type="button"
                          className="split-show-qr"
                          onClick={() =>
                            setQrOverlay({
                              label: account.label,
                              storedPayload: account.qrPayload!,
                              amount: Number(row.amount)
                            })
                          }
                          disabled={isCompleting}
                        >
                          <QrCode size={16} />
                          {t("pay.showQrFullScreen")}
                        </button>
                      )}
                    </label>
                  )}
                </div>
              );
            })}

            <button
              type="button"
              className="split-add-tender"
              onClick={() =>
                setSplitTenders((current) => [
                  ...current,
                  {
                    id: crypto.randomUUID(),
                    method: current.some((row) => row.method === "cash") ? "kbzpay" : "cash",
                    amount: "",
                    reference: ""
                  }
                ])
              }
              disabled={isCompleting || splitTenders.length >= MAX_SPLIT_TENDERS}
            >
              <Plus size={16} />
              {t("pay.addTender")}
            </button>
            {paymentAccountNote && <p className="wallet-payment-note">{paymentAccountNote}</p>}
          </section>
        ) : (
          <section className="wallet-payment-panel" aria-label={t("pay.title")}>
            {paymentAccountsLoading && <p className="wallet-payment-note">{t("pay.loadingMerchantAccounts")}</p>}
            {!paymentAccountsLoading && matchingPaymentAccounts.length > 1 && (
              <label className="field-block compact">
                {t("pay.merchantAccount")}
                <select
                  value={selectedPaymentAccount?.id ?? ""}
                  onChange={(event) => setSelectedPaymentAccountId(event.target.value)}
                  disabled={isCompleting}
                >
                  {matchingPaymentAccounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.label}{account.branchId ? ` - ${t("pay.thisBranch")}` : ` - ${t("pay.allBranches")}`}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {selectedPaymentAccount && (
              <div className="wallet-account-summary">
                <div>
                  <strong>{selectedPaymentAccount.label}</strong>
                  <span>{selectedPaymentAccount.accountReference ?? t("pay.merchantAccountConfigured")}</span>
                </div>
                {selectedPaymentAccount.qrPayload && (
                  <button type="button" onClick={() => void copyPaymentPayload()} disabled={isCompleting} title={t("pay.copyPaymentPayload")}>
                    <Copy size={16} />
                    {t("pay.copyCode")}
                  </button>
                )}
              </div>
            )}
            {selectedPaymentAccount?.qrPayload && (
              <WalletQrView
                label={selectedPaymentAccount.label}
                storedPayload={selectedPaymentAccount.qrPayload}
                amount={totals.total}
                onExpand={() =>
                  setQrOverlay({
                    label: selectedPaymentAccount.label,
                    storedPayload: selectedPaymentAccount.qrPayload!,
                    amount: totals.total
                  })
                }
              />
            )}
            {!paymentAccountsLoading && !selectedPaymentAccount && (
              <p className="wallet-payment-note">{t("pay.noMerchantAccount")}</p>
            )}
            {paymentAccountNote && <p className="wallet-payment-note">{paymentAccountNote}</p>}
            <label className="field-block qr-confirm">
              {t("pay.referenceNumber")}
              <input
                value={reference}
                onChange={(event) => setReference(event.target.value)}
                placeholder={t("pay.referencePlaceholder")}
                disabled={isCompleting}
              />
              <span>{t("pay.confirmAfterWalletSuccess")}</span>
            </label>
          </section>
        )}

        {customerDirectoryEnabled && (
          <section className="customer-assignment" aria-label={t("pay.customer")}>
            {!customerOpen && !selectedCustomer ? (
              <button
                type="button"
                className="customer-collapsed-row"
                onClick={() => setCustomerOpen(true)}
                disabled={isCompleting}
                aria-expanded={false}
              >
                <UserRound size={18} />
                <span>{t("pay.customerOptional")}</span>
                <strong>{t("pay.findCustomer")}</strong>
              </button>
            ) : (
            <>
            <div className="customer-assignment-heading">
              <div>
                <UserRound size={18} />
                <div>
                  <strong>{t("pay.customer")}</strong>
                  <span>{t("pay.customerHint")}</span>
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
                  {t("common.clear")}
                </button>
              )}
            </div>

            {selectedCustomer ? (
              <div className="selected-customer">
                <div>
                  <strong>{selectedCustomer.name}</strong>
                  <span>{selectedCustomer.phone ?? t("pay.noPhone")}</span>
                  {selectedCustomer.priceTier === "wholesale" && <span>{t("trade.wholesaleCustomer")}</span>}
                  {selectedCustomer.creditEnabled && (
                    <span>
                      {t("pay.creditAvailable", {
                        balance: formatMoney(selectedCustomer.creditBalance ?? 0),
                        available: formatMoney(
                          creditAvailable(selectedCustomer.creditLimit, selectedCustomer.creditBalance)
                        ),
                        limit: formatMoney(selectedCustomer.creditLimit ?? 0)
                      })}
                    </span>
                  )}
                </div>
                {(selectedCustomer.creditBalance ?? 0) > 0 && (
                  <div className="khaata-repayment-row">
                    <label>
                      {t("pay.repaymentAmount")}
                      <input
                        inputMode="numeric"
                        value={repaymentAmount}
                        onChange={(event) => setRepaymentAmount(event.target.value)}
                        placeholder="0"
                        disabled={isCompleting}
                      />
                    </label>
                    <button
                      type="button"
                      disabled={isCompleting}
                      onClick={() => {
                        const amount = Number(repaymentAmount);
                        if (!validateLedgerPayment(amount, selectedCustomer.creditBalance ?? 0)) {
                          setRepaymentNote(t("pay.repaymentInvalid"));
                          return;
                        }
                        const clientEntryId = crypto.randomUUID();
                        const storeId = activeClient?.storeId ?? "";
                        const terminal = getCashierTerminalSession(storeId);
                        void (async () => {
                          if ((terminal || sessionRole === "shop_owner") && navigator.onLine && !forceOffline) {
                            const result = sessionRole === "shop_owner"
                              ? await recordCustomerRepayment({
                                  storeId,
                                  customerId: selectedCustomer.id,
                                  amount,
                                  method: "cash",
                                  clientEntryId
                                })
                              : await recordTerminalCustomerRepayment({
                                  storeId,
                                  terminalToken: terminal!.token,
                                  customerId: selectedCustomer.id,
                                  amount,
                                  method: "cash",
                                  clientEntryId
                                });
                            if (result.data !== undefined) {
                              setSelectedCustomer({ ...selectedCustomer, creditBalance: result.data });
                              setRepaymentAmount("");
                              setRepaymentNote(t("pay.repaymentDone", { balance: formatMoney(result.data) }));
                              return;
                            }
                            if (!result.unavailable && result.error) {
                              setRepaymentNote(result.error);
                              return;
                            }
                          }
                          await queueCatalogOperation({
                            localId: `repayment:${clientEntryId}`,
                            storeId,
                            operation: "customer_repayment",
                            payload: { customerId: selectedCustomer.id, amount, method: "cash", clientEntryId },
                            createdAt: new Date().toISOString(),
                            syncStatus: "queued"
                          });
                          setSelectedCustomer({
                            ...selectedCustomer,
                            creditBalance: (selectedCustomer.creditBalance ?? 0) - amount
                          });
                          setRepaymentAmount("");
                          setRepaymentNote(t("pay.repaymentQueued"));
                        })();
                      }}
                    >
                      {t("pay.takeRepayment")}
                    </button>
                    {repaymentNote && <span>{repaymentNote}</span>}
                  </div>
                )}
              </div>
            ) : (
              <>
                <label className="customer-lookup-field">
                  <span>{t("pay.findCustomer")}</span>
                  <input
                    value={customerQuery}
                    onChange={(event) => setCustomerQuery(event.target.value)}
                    placeholder={t("pay.findCustomerPlaceholder")}
                    autoComplete="off"
                    disabled={isCompleting}
                  />
                </label>
                {customersLoading && <p className="customer-lookup-note">{t("pay.findingCustomers")}</p>}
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
                        <span>{customer.phone ?? t("pay.noPhone")}</span>
                      </button>
                    ))}
                  </div>
                )}
                {!customersLoading && customerSearchActive && !terminalCustomers.length && !customerLookupNote && (
                  <p className="customer-lookup-note">{t("pay.noCustomerMatch")}</p>
                )}
                {customerLookupNote && <p className="customer-lookup-note">{customerLookupNote}</p>}
              </>
            )}
            </>
            )}
          </section>
        )}

        <section className={`printer-box ${receiptOptionsOpen ? "is-expanded" : ""}`}>
          <div className="printer-box-summary">
            <div>
              <Printer size={18} />
              <div>
                <strong>{t("pay.receipt")}</strong>
                <span>{printerLabel} · {printerSettings.paperWidth}</span>
              </div>
            </div>
            <button
              type="button"
              className="receipt-settings-toggle"
              aria-label={t("pay.receiptSettings")}
              aria-expanded={receiptOptionsOpen}
              title={t("pay.receiptSettings")}
              onClick={() => setReceiptOptionsOpen((isOpen) => !isOpen)}
              disabled={isCompleting}
            >
              <Settings2 size={18} />
            </button>
          </div>
          {receiptOptionsOpen && (
            <div className="receipt-options">
              <label>
                {t("pay.printer")}
                <select
                  value={printerSettings.printerType}
                  onChange={(event) =>
                    updatePrinterSettings({ printerType: event.target.value as PrinterSettings["printerType"] })
                  }
                  disabled={isCompleting}
                >
                  {enabledModules.includes("browser_print") && <option value="browser">{t("pay.browserPrint")}</option>}
                  {enabledModules.includes("escpos_print") && <option value="escpos_serial">ESC/POS WebSerial</option>}
                </select>
              </label>
              <label>
                {t("pay.paper")}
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
                {t("pay.footer")}
                <input
                  value={printerSettings.receiptFooter}
                  onChange={(event) => updatePrinterSettings({ receiptFooter: event.target.value.slice(0, 180) })}
                  placeholder={t("pay.footerPlaceholder")}
                  disabled={isCompleting}
                />
              </label>
              <label className="receipt-footer-field">
                {t("pay.logoText")}
                <input
                  value={printerSettings.logoText ?? ""}
                  onChange={(event) => updatePrinterSettings({ logoText: event.target.value.slice(0, 60) })}
                  placeholder={t("pay.logoTextPlaceholder")}
                  disabled={isCompleting}
                />
              </label>
              <label className="receipt-footer-field">
                {t("pay.shopAddress")}
                <input
                  value={printerSettings.shopAddress ?? ""}
                  onChange={(event) => updatePrinterSettings({ shopAddress: event.target.value.slice(0, 180) })}
                  placeholder={t("pay.shopAddressPlaceholder")}
                  disabled={isCompleting}
                />
              </label>
              <label className="receipt-footer-field">
                {t("pay.shopPhone")}
                <input
                  value={printerSettings.shopPhone ?? ""}
                  onChange={(event) => updatePrinterSettings({ shopPhone: event.target.value.slice(0, 40) })}
                  placeholder={t("pay.shopPhonePlaceholder")}
                  disabled={isCompleting}
                />
              </label>
            </div>
          )}
        </section>

        </div>

        <footer className="payment-footer">
        <ProgressButton
          busy={isCompleting}
          className="complete-payment"
          onClick={() => void completePayment()}
          disabled={isCompleting || Boolean(printRetryTransaction)}
          title={`${t("pay.confirmPaymentAndPrint")} (F9)`}
        >
          {isCompleting
            ? t("pay.savingSale")
            : t("pay.confirmWithMethod", {
                method: paymentMethodLabel(method),
                amount: formatMoney(totals.total)
              })}
          {!isCompleting && <kbd aria-hidden="true">F9</kbd>}
        </ProgressButton>
        {paymentSucceeded && status ? <SuccessCheck label={status} /> : status && <p className="payment-status">{status}</p>}
        {printRetryTransaction && (
          <ProgressButton className="complete-payment" onClick={() => void retryPrint()}>
            <Printer size={18} />
            {t("pay.retryPrint")}
          </ProgressButton>
        )}
        </footer>
      </section>
      {qrOverlay && (
        <div className="wallet-qr-overlay" role="dialog" aria-modal="true" aria-label={t("pay.showQrFullScreen")} onClick={() => setQrOverlay(null)}>
          <button
            type="button"
            className="wallet-qr-overlay-close"
            onClick={() => setQrOverlay(null)}
            title={t("common.close")}
            aria-label={t("common.close")}
          >
            <X size={22} />
          </button>
          <WalletQrView label={qrOverlay.label} storedPayload={qrOverlay.storedPayload} amount={qrOverlay.amount} />
        </div>
      )}
    </div>
  );
}
