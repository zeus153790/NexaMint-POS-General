import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BadgeDollarSign,
  BarChart3,
  Banknote,
  Boxes,
  Building2,
  Camera,
  CheckCircle2,
  CircleAlert,
  CircleDollarSign,
  Calculator,
  CloudOff,
  PackageSearch,
  ReceiptText,
  RotateCcw,
  LockKeyhole,
  LogOut,
  ShieldCheck,
  SlidersHorizontal,
  ShoppingCart,
  Wifi,
  WifiOff,
  UsersRound,
  ScrollText
} from "lucide-react";
import { CashShiftPanel } from "./components/CashShiftPanel";
import { CartPanel } from "./components/CartPanel";
import { LockScreen } from "./components/LockScreen";
import { ProductGrid } from "./components/ProductGrid";
import { isSellableModule } from "./data/capabilities";
import { moduleNames } from "./data/moduleLabels";
import { shopPresets } from "./data/presets";
import { useCashierShortcuts } from "./hooks/useCashierShortcuts";
import { useHardwareScanner } from "./hooks/useHardwareScanner";
import { isSupabaseUuid, listStoreActivity, listStoreProducts, listTerminalStoreProducts } from "./services/catalogService";
import { getCurrentPlatformClientOwner, signOutPlatformSession } from "./services/platformClientService";
import { isSupabaseConfigured, supabase } from "./services/supabase";
import { clearRememberedOwnerWorkspace } from "./services/ownerWorkspaceSession";
import { getQueuedOpenOrders } from "./services/offlineQueue";
import { countHeldOrders, listOpenOrders, saveOpenOrder } from "./services/openOrderService";
import { nextSyncRetryDelayMs, syncQueuedTransactions, syncResultNeedsRetry } from "./services/syncService";
import { checkClockSkew, type ClockSkew } from "./services/clockSkew";
import { getStoreCheckoutSettings } from "./services/storeSettingsService";
import { setErrorBeaconStoreId } from "./services/errorBeacon";
import { listStoreBranches } from "./services/branchService";
import { formatSyncedTime, useLiveRefresh } from "./hooks/useLiveRefresh";
import {
  POS_REALTIME_EVENT,
  pollingIntervalMs,
  usePosRealtime,
  useRealtimeMode,
  type PosRealtimeScope,
  type RealtimeMode
} from "./services/terminalRealtime";
import {
  TERMINAL_IDLE_TIMEOUT_MS,
  classifyTerminalSessionError,
  clearCashierTerminalSession,
  getCashierTerminalSession,
  lockCashierTerminalSession,
  setCashierSessionNotice,
  touchCashierTerminalSessionActivity
} from "./services/terminalSession";
import { calculateCartTotals, usePOSStore } from "./stores/posStore";
import type { CartItem, OpenOrder, PosModule } from "./types/pos";
import { formatMoney, yangonBusinessDate } from "./utils/currency";
import { DEFAULT_EXPIRY_ALERT_DAYS, expirySummary } from "./utils/expiry";
import { playScanSound, primeScanSound } from "./utils/scanSound";
import { useLanguageStore, useT } from "./i18n/language";
import { createTranslator, type StringKey } from "./i18n/strings";
import { LanguageToggle } from "./components/LanguageToggle";
import { PanelErrorBoundary } from "./components/PanelErrorBoundary";

const OwnerAdminPanel = lazy(async () => ({ default: (await import("./components/OwnerAdminPanel")).OwnerAdminPanel }));
const ProductManager = lazy(async () => ({ default: (await import("./components/ProductManager")).ProductManager }));
const InventoryDashboard = lazy(async () => ({ default: (await import("./components/InventoryDashboard")).InventoryDashboard }));
const ReportsDashboard = lazy(async () => ({ default: (await import("./components/ReportsDashboard")).ReportsDashboard }));
const FinancialManagementPanelLazy = lazy(async () => ({ default: (await import("./components/FinancialManagementPanel")).FinancialManagementPanel }));
const BusinessToolsPanelLazy = lazy(async () => ({ default: (await import("./components/BusinessToolsPanel")).BusinessToolsPanel }));
const ReturnsPanel = lazy(async () => ({ default: (await import("./components/ReturnsPanel")).ReturnsPanel }));
const StaffManager = lazy(async () => ({ default: (await import("./components/StaffManager")).StaffManager }));
const BranchManager = lazy(async () => ({ default: (await import("./components/BranchManager")).BranchManager }));
const ShopSettingsPanel = lazy(async () => ({ default: (await import("./components/ShopSettingsPanel")).ShopSettingsPanel }));
const OfflineSyncPanel = lazy(async () => ({ default: (await import("./components/OfflineSyncPanel")).OfflineSyncPanel }));
const OpenOrdersPanel = lazy(async () => ({ default: (await import("./components/OpenOrdersPanel")).OpenOrdersPanel }));
const CashShiftsDashboard = lazy(async () => ({ default: (await import("./components/CashShiftsDashboard")).CashShiftsDashboard }));
const OwnerActivityPanel = lazy(async () => ({ default: (await import("./components/OwnerActivityPanel")).OwnerActivityPanel }));
const ScannerModal = lazy(async () => ({ default: (await import("./components/ScannerModal")).ScannerModal }));
const PaymentModal = lazy(async () => ({ default: (await import("./components/PaymentModal")).PaymentModal }));
const QuickCalculator = lazy(async () => ({ default: (await import("./components/QuickCalculator")).QuickCalculator }));

type View = "admin" | "pos" | "products" | "inventory" | "reports" | "financial" | "tools" | "returns" | "settings" | "sync" | "team" | "branches" | "orders" | "shifts" | "activity";
type NavItem = { id: View; labelKey: StringKey; icon: typeof ShoppingCart; module?: PosModule };

const shopOwnerNavItems: NavItem[] = [
  { id: "orders", labelKey: "nav.heldOrders", icon: ReceiptText, module: "open_orders" },
  { id: "products", labelKey: "nav.products", icon: PackageSearch },
  { id: "inventory", labelKey: "nav.stock", icon: Boxes },
  { id: "reports", labelKey: "nav.reports", icon: BarChart3, module: "reports" },
  { id: "shifts", labelKey: "nav.cashShifts", icon: Banknote },
  { id: "financial", labelKey: "nav.finances", icon: CircleDollarSign, module: "profit_loss_reports" },
  { id: "tools", labelKey: "nav.businessTools", icon: Calculator, module: "business_calculator" },
  { id: "team", labelKey: "nav.team", icon: UsersRound },
  { id: "activity", labelKey: "nav.activity", icon: ScrollText },
  { id: "branches", labelKey: "nav.branches", icon: Building2, module: "multi_branch" },
  { id: "settings", labelKey: "nav.settings", icon: SlidersHorizontal },
  { id: "sync", labelKey: "nav.offline", icon: CloudOff }
];

const cashierNavItems: NavItem[] = [
  { id: "pos", labelKey: "nav.sell", icon: ShoppingCart },
  { id: "orders", labelKey: "nav.heldOrders", icon: ReceiptText, module: "open_orders" },
  { id: "sync", labelKey: "nav.offline", icon: CloudOff }
];

const managerReturnNavItem: NavItem = { id: "returns", labelKey: "nav.returns", icon: RotateCcw };
const managerShiftsNavItem: NavItem = { id: "shifts", labelKey: "nav.cashShifts", icon: Banknote };

const adminNavItem: NavItem = {
  id: "admin",
  labelKey: "nav.platformAdmin",
  icon: ShieldCheck
};

const superAdminNavItems: NavItem[] = [
  adminNavItem
];

// Shared shop terminals lock after TERMINAL_IDLE_TIMEOUT_MS (20 min) of
// inactivity; the session is retained and the same cashier PIN reopens it.

const viewMeta: Record<View, { eyebrow: string; title: string; description: string }> = {
  admin: {
    eyebrow: "Platform control",
    title: "Client Management",
    description: "Provision shops, assign workflows, and control active subscriptions."
  },
  pos: {
    eyebrow: "Cashier workspace",
    title: "Sell",
    description: "Scan or search products, review the cart, take payment, and print receipts."
  },
  products: {
    eyebrow: "Catalog",
    title: "Products",
    description: "Create items with cost, price, stock, counter, barcode, and tracking rules."
  },
  inventory: {
    eyebrow: "Stock control",
    title: "Stock",
    description: "Receive supplier stock with invoice references, post count corrections, and record accountable write-offs for this shop only."
  },
  reports: {
    eyebrow: "Owner reports",
    title: "Reports",
    description: "Track real revenue, cost of goods, margins, top products, and inventory health."
  },
  financial: {
    eyebrow: "Owner finances",
    title: "Financial management",
    description: "Review accrual profit, manage expenses and payment balances, and export a branch-aware report."
  },
  tools: {
    eyebrow: "Business planning",
    title: "Business tools",
    description: "Calculate product margins, estimate break-even sales, and track measurable shop targets."
  },
  returns: {
    eyebrow: "Manager control",
    title: "Returns",
    description: "Find a completed receipt, return only approved quantities, and reconcile the refund in this cash shift."
  },
  sync: {
    eyebrow: "Offline queue",
    title: "Offline Queue",
    description: "Keep transactions ready for Supabase when internet returns."
  },
  team: {
    eyebrow: "Access control",
    title: "Cashier Team",
    description: "Create PIN-backed cashier identities and keep access accountable per shop."
  },
  branches: {
    eyebrow: "Multi-branch control",
    title: "Branches",
    description: "Register branches, assign stock, and keep each terminal and staff PIN accountable to its location."
  },
  settings: {
    eyebrow: "Shop setup",
    title: "Checkout and counters",
    description: "Set the store tax rate and organize products into counters or departments."
  },
  orders: {
    eyebrow: "Order queue",
    title: "Held orders",
    description: "Resume saved orders for the active branch without reserving stock."
  },
  activity: {
    eyebrow: "Owner visibility",
    title: "Activity",
    description: "Price and cost changes, staff PIN and role changes, terminal registrations, returns, and app errors for this shop."
  },
  shifts: {
    eyebrow: "Shop operations",
    title: "Cash shifts",
    description: "Monitor open drawers and review cash shift close-outs for your authorized branch."
  }
};

// View headers come from the dictionary so the workspace header follows the
// terminal language; viewMeta above remains the English fallback.
const cashierViewMetaKeys: Partial<Record<View, { eyebrow: StringKey; title: StringKey; description: StringKey }>> = {
  pos: { eyebrow: "view.posEyebrow", title: "view.posTitle", description: "view.posDescription" },
  orders: { eyebrow: "view.ordersEyebrow", title: "view.ordersTitle", description: "view.ordersDescription" },
  returns: { eyebrow: "view.returnsEyebrow", title: "view.returnsTitle", description: "view.returnsDescription" },
  sync: { eyebrow: "view.syncEyebrow", title: "view.syncTitle", description: "view.syncDescription" },
  shifts: { eyebrow: "view.shiftsEyebrow", title: "view.shiftsTitle", description: "view.shiftsDescription" },
  products: { eyebrow: "view.productsEyebrow", title: "view.productsTitle", description: "view.productsDescription" },
  inventory: { eyebrow: "view.inventoryEyebrow", title: "view.inventoryTitle", description: "view.inventoryDescription" },
  reports: { eyebrow: "view.reportsEyebrow", title: "view.reportsTitle", description: "view.reportsDescription" },
  financial: { eyebrow: "view.financialEyebrow", title: "view.financialTitle", description: "view.financialDescription" },
  tools: { eyebrow: "view.toolsEyebrow", title: "view.toolsTitle", description: "view.toolsDescription" },
  team: { eyebrow: "view.teamEyebrow", title: "view.teamTitle", description: "view.teamDescription" },
  activity: { eyebrow: "view.activityEyebrow", title: "view.activityTitle", description: "view.activityDescription" },
  branches: { eyebrow: "view.branchesEyebrow", title: "view.branchesTitle", description: "view.branchesDescription" },
  settings: { eyebrow: "view.settingsEyebrow", title: "view.settingsTitle", description: "view.settingsDescription" },
  admin: { eyebrow: "view.adminEyebrow", title: "view.adminTitle", description: "view.adminDescription" }
};

function cartChanged(before: CartItem[], after: CartItem[]) {
  if (before.length !== after.length) {
    return true;
  }

  const beforeQuantities = new Map(before.map((item) => [item.lineId, item.quantity]));
  return after.some((item) => beforeQuantities.get(item.lineId) !== item.quantity);
}

function OnlineStatus({
  forceOffline,
  lastSyncedAt,
  realtimeMode
}: {
  forceOffline: boolean;
  lastSyncedAt?: number | null;
  realtimeMode?: RealtimeMode;
}) {
  const t = useT();
  const [isOnline, setIsOnline] = useState(navigator.onLine);

  useEffect(() => {
    const update = () => setIsOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  const effectiveOnline = isOnline && !forceOffline;
  const Icon = effectiveOnline ? Wifi : WifiOff;

  return (
    <span
      className={`status-pill ${effectiveOnline ? "online" : "offline"}`}
      title={lastSyncedAt ? t("common.lastSynced", { time: formatSyncedTime(lastSyncedAt) }) : undefined}
    >
      <Icon size={16} />
      {effectiveOnline ? t("common.online") : t("common.offline")}
      {effectiveOnline && realtimeMode ? (
        <small className="status-pill-synced">
          {realtimeMode === "live" ? t("common.live") : t("common.polling")}
        </small>
      ) : null}
      {effectiveOnline && lastSyncedAt ? (
        <small className="status-pill-synced">{formatSyncedTime(lastSyncedAt)}</small>
      ) : null}
    </span>
  );
}

function ModuleStrip() {
  const t = useT();
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const modules = enabledModules.filter(isSellableModule).slice(0, 8);

  return (
    <div className="module-strip" aria-label={t("app.enabledWorkflows")}>
      {modules.map((module) => (
        <span key={module}>{moduleNames[module]}</span>
      ))}
    </div>
  );
}

function DashboardView({ onScan, onHoldOrder }: { onScan: (code: string) => void; onHoldOrder: () => void }) {
  const cart = usePOSStore((state) => state.cart);
  const discount = usePOSStore((state) => state.discount);
  const taxRate = usePOSStore((state) => state.taxRate);
  const totals = useMemo(() => calculateCartTotals(cart, discount, taxRate), [cart, discount, taxRate]);

  return (
    <>
      <CashShiftPanel />
      <div className="pos-layout">
        <section className="workbench">
          <ProductGrid onScan={onScan} />
        </section>
        <aside className="cart-rail">
          <CartPanel totals={totals} onHoldOrder={onHoldOrder} />
        </aside>
      </div>
    </>
  );
}

type CheckoutActionsProps = {
  className: string;
  canScan: boolean;
  cartCount: number;
  total: number;
  canQueue: boolean;
  onOpenQueue: () => void;
  onOpenScanner: () => void;
  onOpenPayment: () => void;
};

function CheckoutActions({
  className,
  canScan,
  cartCount,
  total,
  canQueue,
  onOpenQueue,
  onOpenScanner,
  onOpenPayment
}: CheckoutActionsProps) {
  const t = useT();
  return (
    <div className={`checkout-actions ${className}`} aria-label={t("checkout.pay")}>
      {canQueue && (
        <button className="queue-action" type="button" onClick={onOpenQueue} title={t("checkout.openHeldOrders")}>
          <ReceiptText size={19} />
          <span>{t("checkout.orderQueue")}</span>
        </button>
      )}
      {canScan && (
        <button
          className="scan-action"
          type="button"
          onClick={onOpenScanner}
          title={t("checkout.openScanner")}
        >
          <Camera size={20} />
          {t("checkout.scan")}
        </button>
      )}
      <button
        className="pay-action"
        type="button"
        onClick={onOpenPayment}
        disabled={cartCount === 0}
        title={`${t("checkout.payTitle")} (F9)`}
        aria-label={t("checkout.payAmount", { amount: formatMoney(total) })}
      >
        <BadgeDollarSign size={20} />
        <span className="primary-action-copy">
          <span>
            {t("checkout.pay")} <kbd aria-hidden="true">F9</kbd>
          </span>
          <strong>{formatMoney(total)}</strong>
        </span>
      </button>
    </div>
  );
}

function App() {
  const t = useT();
  const [activeView, setActiveView] = useState<View>("pos");
  const [scannerOpen, setScannerOpen] = useState(false);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [calculatorOpen, setCalculatorOpen] = useState(false);
  const [heldOrderCount, setHeldOrderCount] = useState(0);
  const [toast, setToast] = useState("");
  const [clockSkew, setClockSkew] = useState<ClockSkew | null>(null);
  const isUnlocked = usePOSStore((state) => state.isUnlocked);
  const selectedPresetId = usePOSStore((state) => state.selectedPresetId);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const addByScannedCode = usePOSStore((state) => state.addByScannedCode);
  const cart = usePOSStore((state) => state.cart);
  const clearCart = usePOSStore((state) => state.clearCart);
  const productCount = usePOSStore((state) => state.products.length);
  const forceOffline = usePOSStore((state) => state.forceOffline);
  const setForceOffline = usePOSStore((state) => state.setForceOffline);
  const lockTerminal = usePOSStore((state) => state.lockTerminal);
  const storeName = usePOSStore((state) => state.storeName);
  const cashierName = usePOSStore((state) => state.cashierName);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const clients = usePOSStore((state) => state.clients);
  const branches = usePOSStore((state) => state.branches);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const setActiveBranch = usePOSStore((state) => state.setActiveBranch);
  const discount = usePOSStore((state) => state.discount);
  const taxRate = usePOSStore((state) => state.taxRate);
  const setProductsForActiveTenant = usePOSStore((state) => state.setProductsForActiveTenant);
  const setActivityForActiveTenant = usePOSStore((state) => state.setActivityForActiveTenant);
  const setTaxRate = usePOSStore((state) => state.setTaxRate);
  const setBranches = usePOSStore((state) => state.setBranches);
  const refreshActiveClientProfile = usePOSStore((state) => state.refreshActiveClientProfile);
  const failedHoldLocalIdRef = useRef("");
  const wasUnlockedRef = useRef(false);

  useEffect(() => {
    if (!supabase) return;
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event !== "SIGNED_OUT" && event !== "SIGNED_IN") return;
      const current = usePOSStore.getState();
      if (!current.isUnlocked || (current.sessionRole !== "shop_owner" && current.sessionRole !== "super_admin")) return;
      clearRememberedOwnerWorkspace();
      // A retained (locked) cashier session survives an owner visit; it
      // still needs the same cashier PIN to reopen.
      current.lockTerminal();
      setActiveView("pos");
    });
    return () => subscription.unsubscribe();
  }, []);
  const totals = calculateCartTotals(cart, discount, taxRate);
  const activeStoreId = useMemo(
    () => clients.find((client) => client.id === activeClientId)?.storeId ?? activeClientId,
    [activeClientId, clients]
  );
  const activeBranch = useMemo(
    () => branches.find((branch) => branch.id === activeBranchId && branch.isActive) ?? branches.find((branch) => branch.isActive),
    [activeBranchId, branches]
  );
  const terminalSession = getCashierTerminalSession(activeStoreId);
  useEffect(() => {
    setErrorBeaconStoreId(activeStoreId);
  }, [activeStoreId]);
  const realtimeMode = useRealtimeMode();
  const canProcessReturns = sessionRole === "client" && terminalSession?.cashierRole === "manager";
  const visibleView: View =
    sessionRole === "client"
      ? activeView === "pos" || activeView === "sync" || activeView === "orders" || (activeView === "returns" && canProcessReturns) || (activeView === "shifts" && canProcessReturns)
        ? activeView
        : "pos"
      : sessionRole === "shop_owner"
        ? activeView === "orders" ||
          activeView === "products" ||
          activeView === "inventory" ||
          activeView === "reports" ||
          activeView === "financial" ||
          activeView === "tools" ||
          activeView === "shifts" ||
          activeView === "team" ||
          activeView === "activity" ||
          activeView === "branches" ||
          activeView === "settings" ||
          activeView === "sync"
          ? activeView
          : "reports"
        : "admin";

  const scanEnabled =
    visibleView === "pos" && enabledModules.includes("hardware_scan") && !paymentOpen && !scannerOpen;

  useEffect(() => {
    const primeAudio = () => primeScanSound();
    window.addEventListener("pointerdown", primeAudio, { capture: true, passive: true });
    window.addEventListener("keydown", primeAudio, true);
    return () => {
      window.removeEventListener("pointerdown", primeAudio, true);
      window.removeEventListener("keydown", primeAudio, true);
    };
  }, []);

  const handleScan = useCallback((code: string) => {
    const previousCart = usePOSStore.getState().cart;
    const product = addByScannedCode(code);
    const wasAdded = cartChanged(previousCart, usePOSStore.getState().cart);
    void playScanSound(wasAdded ? "success" : "error");
    const expiredOnly = product
      ? expirySummary(product, yangonBusinessDate(), product.expiryAlertDays ?? DEFAULT_EXPIRY_ALERT_DAYS).expiredOnly
      : false;
    setToast(
      wasAdded
        ? t("toast.itemAdded", { name: product?.name ?? t("toast.item") })
        : product && expiredOnly
          ? t("expiry.blockedToast", { name: product.name })
          : product
            ? t("toast.stockUnavailable", { name: product.name })
            : t("toast.noProductForCode", { code })
    );
    window.setTimeout(() => setToast(""), 2200);
  }, [addByScannedCode, t]);

  const holdCurrentOrder = useCallback(async () => {
    const state = usePOSStore.getState();
    if (!state.cart.length || !activeStoreId || !activeBranch?.id) return;
    try {
      const queuedOrders = await getQueuedOpenOrders(activeStoreId);
      const existing = queuedOrders.find(
        (order) =>
          order.id === state.activeOrderId ||
          order.localId === state.activeOrderId ||
          (failedHoldLocalIdRef.current && order.localId === failedHoldLocalIdRef.current)
      );
      // Held-order label: ask who/what this order is for so the held list
      // is recognisable, not just order numbers. Cancel aborts the hold;
      // blank keeps no label.
      const labelInput = window.prompt(t("orders.labelPrompt"), existing?.customerName ?? "");
      if (labelInput === null) return;
      const heldLabel = labelInput.trim().slice(0, 120) || undefined;
      const localId = existing?.localId ?? crypto.randomUUID();
      const totalsForOrder = calculateCartTotals(state.cart, state.discount, state.taxRate);
      const now = new Date().toISOString();
      const order: OpenOrder = {
        id: existing?.id ?? localId,
        localId,
        serverId: existing?.serverId,
        storeId: activeStoreId,
        branchId: terminalSession?.branchId ?? activeBranch.id,
        branchName: terminalSession?.branchName ?? activeBranch.name,
        orderNumber: existing?.orderNumber ?? `LOCAL-${now.replace(/[-:.TZ]/g, "").slice(4, 14)}`,
        customerName: heldLabel,
        tableReference: existing?.tableReference,
        customerReference: existing?.customerReference,
        assignedToMemberId: existing?.assignedToMemberId ?? terminalSession?.cashierId,
        status: "held",
        version: existing?.version ?? 1,
        notes: existing?.notes,
        items: state.cart.map((item) => ({ ...item, roundNumber: item.roundNumber ?? 1 })),
        subtotal: totalsForOrder.subtotal,
        discount: totalsForOrder.discount,
        tax: totalsForOrder.tax,
        total: totalsForOrder.total,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        syncStatus: existing?.syncStatus ?? "local"
      };
      const access = sessionRole === "shop_owner" ? { ownerAccess: true } : { terminalToken: terminalSession?.token };
      const saved = await saveOpenOrder(order, access);
      if (saved.error) {
        // Loud failure: never silently clear the cart into a local-only
        // order other devices cannot see. Keep the cart so the cashier
        // can retry; the queued local copy reuses the same localId.
        failedHoldLocalIdRef.current = localId;
        setToast(t("toast.orderHeldLocalOnly"));
        window.setTimeout(() => setToast(""), 6000);
        return;
      }
      failedHoldLocalIdRef.current = "";
      clearCart();
      setActiveView("orders");
      // Offline holds are queued on this device only until sync; say so
      // loudly instead of implying other devices can already see it.
      const localOnly = saved.order.syncStatus !== "synced";
      setToast(localOnly ? t("toast.orderHeldLocalOnly") : t("toast.orderHeld"));
      window.setTimeout(() => setToast(""), localOnly ? 6000 : 2600);
    } catch (error) {
      setToast(error instanceof Error ? t("toast.orderHoldFailed", { message: error.message }) : t("toast.orderHoldFailedCartKept"));
      window.setTimeout(() => setToast(""), 3200);
    }
  }, [activeBranch, activeStoreId, clearCart, sessionRole, t, terminalSession]);

  useHardwareScanner({
    enabled: scanEnabled,
    onScan: handleScan
  });

  // Till keyboard shortcuts (see utils/cashierShortcuts). Disabled while any
  // modal owns the keyboard; PaymentModal registers its own payment-context
  // shortcuts. Handlers read fresh store state so they never act on a stale
  // cart.
  useCashierShortcuts({
    enabled: visibleView === "pos" && isUnlocked && !paymentOpen && !scannerOpen && !calculatorOpen,
    context: "till",
    handlers: {
      "focus-search": () => {
        const searchInput = document.querySelector<HTMLInputElement>("[data-cashier-search]");
        searchInput?.focus();
        searchInput?.select();
      },
      pay: () => {
        if (usePOSStore.getState().cart.length > 0) {
          setPaymentOpen(true);
        }
      },
      "hold-order": () => {
        if (enabledModules.includes("open_orders") && usePOSStore.getState().cart.length > 0) {
          void holdCurrentOrder();
        }
      },
      "clear-cart": () => {
        const state = usePOSStore.getState();
        if (state.cart.length > 0 && window.confirm("Clear the current cart?")) {
          state.clearCart();
        }
      },
      "qty-increase": () => {
        const state = usePOSStore.getState();
        const lastLine = state.cart[state.cart.length - 1];
        if (lastLine) {
          state.updateQuantity(lastLine.lineId, lastLine.quantity + 1);
        }
      },
      "qty-decrease": () => {
        const state = usePOSStore.getState();
        const lastLine = state.cart[state.cart.length - 1];
        if (lastLine) {
          state.updateQuantity(lastLine.lineId, lastLine.quantity - 1);
        }
      },
      escape: () => {
        const state = usePOSStore.getState();
        if (state.search) {
          state.setSearch("");
        }
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      }
    }
  });

  // ---- Cross-device live sync (whole system) ----
  // Server is source of truth; realtime Broadcast triggers immediate RPC
  // refreshes when configured, and every device also polls shared entities while
  // visible and refreshes on focus/visibility/online. Intervals are
  // staggered by urgency and payload size to respect the Supabase free
  // tier: held orders 5s (panel), catalog/stock 20s, sales activity 45s,
  // branches + checkout settings 60s. Cart/local edits are never touched:
  // catalog refresh replaces the product list only, cart lines keep their
  // snapshot prices until checkout re-derives them server-side.
  // Session ended server-side (expired/revoked): clear it and explain on
  // the lock screen instead of silently logging the cashier out. This is
  // also the online revalidation for an offline-restored session.
  const endCashierSession = useCallback(
    (notice: "expired" | "revoked") => {
      clearCashierTerminalSession();
      setCashierSessionNotice(notice);
      lockTerminal({ clearLockedCart: true });
      setActiveView("pos");
    },
    [lockTerminal]
  );

  const refreshCatalog = useCallback(async () => {
    if (!isUnlocked || !isSupabaseConfigured || !isSupabaseUuid(activeStoreId) || forceOffline) return;
    if (sessionRole === "shop_owner") {
      if (!activeBranch?.id || !isSupabaseUuid(activeBranch.id)) return;
      const branchId = activeBranch.id;
      const result = await listStoreProducts(activeStoreId, branchId, { skipUnchanged: true });
      if (result.products && usePOSStore.getState().activeBranchId === branchId) {
        setProductsForActiveTenant(result.products, "owner");
      }
    } else if (sessionRole === "client" && terminalSession?.token) {
      const result = await listTerminalStoreProducts(activeStoreId, terminalSession.token, { skipUnchanged: true });
      if (result.products) {
        setProductsForActiveTenant(result.products, "cashier");
      } else if (classifyTerminalSessionError(result.error) === "revoked") {
        endCashierSession("revoked");
      }
    }
  }, [activeBranch?.id, activeStoreId, endCashierSession, forceOffline, isUnlocked, sessionRole, setProductsForActiveTenant, terminalSession?.token]);

  const refreshActivity = useCallback(async () => {
    if (
      sessionRole !== "shop_owner" || !isUnlocked || forceOffline ||
      !isSupabaseConfigured || !isSupabaseUuid(activeStoreId) ||
      !activeBranch?.id || !isSupabaseUuid(activeBranch.id)
    ) return;
    const branchId = activeBranch.id;
    const result = await listStoreActivity(activeStoreId, branchId);
    if (result.activity && usePOSStore.getState().activeBranchId === branchId) {
      setActivityForActiveTenant(result.activity);
    }
  }, [activeBranch?.id, activeStoreId, forceOffline, isUnlocked, sessionRole, setActivityForActiveTenant]);

  const refreshBranchesAndSettings = useCallback(async () => {
    if (!isUnlocked || forceOffline || !isSupabaseConfigured || !isSupabaseUuid(activeStoreId)) return;
    if (sessionRole === "shop_owner") {
      const [branchResult, settingsResult, profileResult] = await Promise.all([
        listStoreBranches(activeStoreId),
        getStoreCheckoutSettings(activeStoreId),
        // Counters/categories + module licensing + trial state live on the
        // client profile; refresh so another device's changes appear here.
        getCurrentPlatformClientOwner().catch(() => ({}) as Awaited<ReturnType<typeof getCurrentPlatformClientOwner>>)
      ]);
      if (profileResult.client) refreshActiveClientProfile(profileResult.client);
      if (branchResult.branches?.length) {
        setBranches(branchResult.branches, usePOSStore.getState().activeBranchId);
      }
      if (settingsResult.settings) setTaxRate(settingsResult.settings.taxRate);
    } else if (sessionRole === "client" && terminalSession?.token) {
      const settingsResult = await getStoreCheckoutSettings(activeStoreId, terminalSession.token);
      if (settingsResult.settings) setTaxRate(settingsResult.settings.taxRate);
      else if (classifyTerminalSessionError(settingsResult.error) === "revoked") endCashierSession("revoked");
    }
  }, [activeStoreId, endCashierSession, forceOffline, isUnlocked, refreshActiveClientProfile, sessionRole, setBranches, setTaxRate, terminalSession?.token]);

  const refreshOwnerBranchData = useCallback(async () => {
    await Promise.all([refreshCatalog(), refreshActivity()]);
  }, [refreshActivity, refreshCatalog]);

  // While realtime is live, polling relaxes to a safety net (catalog 60s,
  // held badge 30s); in polling mode the original intervals apply exactly.
  const catalogSync = useLiveRefresh(refreshCatalog, {
    intervalMs: pollingIntervalMs(20000, 60000, realtimeMode),
    enabled: isUnlocked
  });
  useLiveRefresh(refreshActivity, { intervalMs: 90000, enabled: isUnlocked && sessionRole === "shop_owner" });
  useLiveRefresh(refreshBranchesAndSettings, { intervalMs: 60000, enabled: isUnlocked, runImmediately: false });

  // Held-order badge: a cashier on the Sell screen learns another device
  // queued an order without opening the queue first.
  const refreshHeldCount = useCallback(async () => {
    if (
      !isUnlocked || forceOffline || !enabledModules.includes("open_orders") ||
      !isSupabaseConfigured || !isSupabaseUuid(activeStoreId) || !activeBranch?.id
    ) return;
    const access = sessionRole === "shop_owner" ? { ownerAccess: true } : { terminalToken: terminalSession?.token };
    if (sessionRole !== "shop_owner" && !terminalSession?.token) return;
    const result = await countHeldOrders(activeStoreId, activeBranch.id, access);
    if (!result.error && typeof result.count === "number") setHeldOrderCount(result.count);
  }, [activeBranch?.id, activeStoreId, enabledModules, forceOffline, isUnlocked, sessionRole, terminalSession?.token]);
  useLiveRefresh(refreshHeldCount, {
    intervalMs: pollingIntervalMs(10000, 30000, realtimeMode),
    enabled: isUnlocked
  });

  // Realtime Broadcast (Phase B/C): minimal payloads only trigger the same
  // RPC refreshes as polling. Until the dashboard signing-key/migration
  // steps are done, minting reports not-configured and this stays in
  // polling mode with no behavior change.
  const handleRealtimeScope = useCallback(
    (scope: PosRealtimeScope) => {
      window.dispatchEvent(new CustomEvent(POS_REALTIME_EVENT, { detail: { scope } }));
      if (scope === "catalog") void refreshCatalog();
      if (scope === "open_orders") void refreshHeldCount();
      if (scope === "cash_shifts" && sessionRole === "shop_owner") void refreshActivity();
    },
    [refreshActivity, refreshCatalog, refreshHeldCount, sessionRole]
  );
  const handleRealtimeSessionRevoked = useCallback(() => {
    // Mint said the terminal session is invalid. Confirm through the
    // catalog RPC before ending the cashier session: a mint-side setup
    // problem must degrade to polling, never kick the cashier out.
    if (sessionRole !== "client" || !terminalSession?.token || !isSupabaseUuid(activeStoreId)) return;
    void listTerminalStoreProducts(activeStoreId, terminalSession.token).then((result) => {
      if (classifyTerminalSessionError(result.error) === "revoked") {
        endCashierSession("revoked");
      }
    });
  }, [activeStoreId, endCashierSession, sessionRole, terminalSession?.token]);
  usePosRealtime({
    enabled:
      isUnlocked &&
      !forceOffline &&
      isSupabaseConfigured &&
      isSupabaseUuid(activeStoreId) &&
      (sessionRole === "client" || sessionRole === "shop_owner"),
    kind: sessionRole === "shop_owner" ? "owner" : sessionRole === "client" ? "terminal" : null,
    storeId: isSupabaseUuid(activeStoreId) ? activeStoreId : undefined,
    branchId:
      sessionRole === "client" ? terminalSession?.branchId ?? activeBranch?.id : activeBranch?.id,
    sessionToken: terminalSession?.token,
    onScope: handleRealtimeScope,
    onSessionRevoked: handleRealtimeSessionRevoked
  });

  useEffect(() => {
    const refresh = () => void refreshOwnerBranchData();
    window.addEventListener("nexamint:remote-data-synced", refresh);
    return () => window.removeEventListener("nexamint:remote-data-synced", refresh);
  }, [refreshOwnerBranchData]);

  useEffect(() => {
    if (!isUnlocked || sessionRole !== "client" || !isSupabaseConfigured) {
      return;
    }

    const expiresAt = terminalSession?.expiresAt ? new Date(terminalSession.expiresAt).getTime() : 0;
    const delay = expiresAt - Date.now();
    if (!Number.isFinite(expiresAt) || delay <= 0) {
      endCashierSession("expired");
      return;
    }

    const timer = window.setTimeout(() => {
      endCashierSession("expired");
    }, delay + 100);
    return () => window.clearTimeout(timer);
  }, [endCashierSession, isUnlocked, sessionRole, terminalSession?.expiresAt]);

  useEffect(() => {
    if (!isUnlocked || sessionRole !== "client" || !isSupabaseConfigured || !terminalSession) {
      return;
    }

    let idleTimer: number | undefined;
    let lastActivityAt = Date.now();
    let disposed = false;

    const lockForInactivity = () => {
      if (disposed) {
        return;
      }
      // Idle locks, never logs out: branch/shift context is retained and
      // the same cashier PIN reopens the terminal.
      lockCashierTerminalSession();
      lockTerminal({
        ownerKey: terminalSession?.cashierId ? `cashier:${terminalSession.cashierId}` : undefined
      });
      setActiveView("pos");
    };

    const scheduleIdleLock = () => {
      window.clearTimeout(idleTimer);
      const remaining = TERMINAL_IDLE_TIMEOUT_MS - (Date.now() - lastActivityAt);
      idleTimer = window.setTimeout(lockForInactivity, Math.max(0, remaining));
    };

    const recordActivity = () => {
      lastActivityAt = Date.now();
      touchCashierTerminalSessionActivity(lastActivityAt);
      scheduleIdleLock();
    };

    const recheckIdleTime = () => {
      if (Date.now() - lastActivityAt >= TERMINAL_IDLE_TIMEOUT_MS) {
        lockForInactivity();
        return;
      }
      scheduleIdleLock();
    };

    scheduleIdleLock();
    window.addEventListener("pointerdown", recordActivity, { passive: true });
    window.addEventListener("keydown", recordActivity);
    window.addEventListener("touchstart", recordActivity, { passive: true });
    window.addEventListener("focus", recheckIdleTime);
    document.addEventListener("visibilitychange", recheckIdleTime);

    return () => {
      disposed = true;
      window.clearTimeout(idleTimer);
      window.removeEventListener("pointerdown", recordActivity);
      window.removeEventListener("keydown", recordActivity);
      window.removeEventListener("touchstart", recordActivity);
      window.removeEventListener("focus", recheckIdleTime);
      document.removeEventListener("visibilitychange", recheckIdleTime);
    };
  }, [isUnlocked, lockTerminal, sessionRole, terminalSession?.token]);

  useEffect(() => {
    let disposed = false;
    let syncing = false;
    // Auto-retry with backoff: router-up/ISP-down keeps navigator.onLine
    // true, so no "online" event ever re-fires after a failed round.
    // Retry after 60s, doubling to a 5-minute cap, only while visible;
    // a hidden tab defers to the next visibilitychange instead of
    // burning battery/data in the background.
    let retryTimer: number | undefined;
    let consecutiveFailedRounds = 0;
    let retryPending = false;

    const scheduleRetry = () => {
      window.clearTimeout(retryTimer);
      retryPending = true;
      retryTimer = window.setTimeout(() => {
        retryPending = false;
        if (document.visibilityState !== "visible") {
          retryPending = true;
          return;
        }
        void syncWhenPossible();
      }, nextSyncRetryDelayMs(consecutiveFailedRounds));
    };

    const syncWhenPossible = async () => {
      if (disposed || syncing || !navigator.onLine || !isUnlocked || forceOffline || !isSupabaseUuid(activeStoreId)) {
        return;
      }

      syncing = true;
      try {
        const result = await syncQueuedTransactions(activeStoreId);
        const branchId = activeBranch?.id;
        if (
          !disposed &&
          sessionRole === "shop_owner" &&
          isSupabaseUuid(branchId) &&
          (result.synced > 0 || result.catalogSynced > 0)
        ) {
          const [catalogResult, activityResult] = await Promise.all([
            listStoreProducts(activeStoreId, branchId),
            listStoreActivity(activeStoreId, branchId)
          ]);

          const stateAfterRefresh = usePOSStore.getState();
          if (
            !disposed &&
            stateAfterRefresh.activeClientId === activeClientId &&
            stateAfterRefresh.activeBranchId === branchId
          ) {
            if (catalogResult.products) {
              setProductsForActiveTenant(catalogResult.products, "owner");
            }
            if (activityResult.activity) {
              setActivityForActiveTenant(activityResult.activity);
            }
          }
        }
        if (!disposed && syncResultNeedsRetry(result)) {
          consecutiveFailedRounds += 1;
          scheduleRetry();
        } else if (!disposed) {
          consecutiveFailedRounds = 0;
          retryPending = false;
          window.clearTimeout(retryTimer);
        }
        if (!disposed && (result.synced > 0 || result.catalogSynced > 0)) {
          // Read the language at toast time so toggling it does not re-run sync.
          const translate = createTranslator(useLanguageStore.getState().language);
          setToast(
            result.synced && result.catalogSynced
              ? translate("toast.salesAndCatalogSynced", { sales: result.synced, catalog: result.catalogSynced })
              : result.synced
                ? translate("toast.salesSynced", { count: result.synced })
                : translate("toast.catalogSynced", { count: result.catalogSynced })
          );
          window.setTimeout(() => setToast(""), 2200);
        }
      } catch {
        // The queue preserves the operation; the Offline Queue view exposes
        // any retry error, and the backoff timer tries again on its own.
        if (!disposed) {
          consecutiveFailedRounds += 1;
          scheduleRetry();
        }
      } finally {
        syncing = false;
      }
    };

    const handleOnline = () => {
      void syncWhenPossible();
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible" && retryPending) {
        retryPending = false;
        void syncWhenPossible();
      }
    };

    if (isSupabaseConfigured) {
      void syncWhenPossible();
      window.addEventListener("online", handleOnline);
      document.addEventListener("visibilitychange", handleVisibility);
    }

    return () => {
      disposed = true;
      window.clearTimeout(retryTimer);
      window.removeEventListener("online", handleOnline);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [
    activeBranch?.id,
    activeClientId,
    activeStoreId,
    forceOffline,
    isUnlocked,
    sessionRole,
    setActivityForActiveTenant,
    setProductsForActiveTenant
  ]);

  // Clock-skew warning at unlock (audit section 3): compare the device
  // clock with the server's once per unlock; silent when in sync,
  // offline, or before the get_server_time migration is live.
  useEffect(() => {
    if (!isUnlocked || forceOffline || sessionRole === "super_admin") {
      return;
    }
    let disposed = false;
    void checkClockSkew().then((skew) => {
      if (!disposed) {
        setClockSkew(skew);
      }
    });
    return () => {
      disposed = true;
    };
  }, [forceOffline, isUnlocked, sessionRole]);

  // Ask the browser to keep IndexedDB/localStorage under storage pressure
  // (cheap Android tablets evict best-effort storage; the offline queue
  // must survive). Best-effort: denial changes nothing.
  useEffect(() => {
    if (typeof navigator !== "undefined" && navigator.storage?.persist) {
      void navigator.storage.persist().catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    if (!isUnlocked && activeView !== "pos") {
      setActiveView("pos");
      wasUnlockedRef.current = false;
      return;
    }

    if (!isUnlocked) {
      wasUnlockedRef.current = false;
      return;
    }

    const startedNewSession = !wasUnlockedRef.current;
    wasUnlockedRef.current = true;

    if (startedNewSession) {
      setActiveView(sessionRole === "super_admin" ? "admin" : sessionRole === "shop_owner" ? "reports" : "pos");
      return;
    }

    if (
      sessionRole === "client" &&
      activeView !== "pos" &&
      activeView !== "sync" &&
      activeView !== "orders" &&
      !(activeView === "shifts" && canProcessReturns) &&
      !(activeView === "returns" && canProcessReturns)
    ) {
      setActiveView("pos");
      return;
    }

    if (
      sessionRole === "shop_owner" &&
      activeView !== "orders" &&
      activeView !== "products" &&
      activeView !== "inventory" &&
      activeView !== "reports" &&
      activeView !== "financial" &&
      activeView !== "tools" &&
      activeView !== "shifts" &&
      activeView !== "team" &&
      activeView !== "branches" &&
      activeView !== "settings" &&
      activeView !== "sync"
    ) {
      setActiveView("reports");
      return;
    }

    if (sessionRole === "super_admin" && activeView !== "admin") {
      setActiveView("admin");
    }
  }, [activeView, canProcessReturns, isUnlocked, sessionRole]);

  if (!isUnlocked) {
    return <LockScreen />;
  }

  const navItems = (
    sessionRole === "super_admin"
      ? superAdminNavItems
      : sessionRole === "shop_owner"
        ? shopOwnerNavItems
        : canProcessReturns
          ? [...cashierNavItems, managerReturnNavItem, managerShiftsNavItem]
          : cashierNavItems
  ).filter(
    (item) => item.id === "admin" || !item.module || enabledModules.includes(item.module)
  );
  const selectedPreset = shopPresets.find((preset) => preset.id === selectedPresetId);
  const metaKeys = cashierViewMetaKeys[visibleView];
  const currentMeta = metaKeys
    ? { eyebrow: t(metaKeys.eyebrow), title: t(metaKeys.title), description: t(metaKeys.description) }
    : viewMeta[visibleView];
  const changeOwnerBranch = (branchId: string) => {
    if (branchId === activeBranchId) {
      return;
    }
    if (cart.length && !window.confirm(t("app.switchBranchConfirm"))) {
      return;
    }
    setActiveBranch(branchId);
  };
  // Lock retains the cashier session (PIN of the same cashier reopens it,
  // shift context intact). Logout clears it so another cashier can sign in.
  const lockOnly = async () => {
    if (sessionRole === "client") {
      lockCashierTerminalSession();
    } else {
      // Owner/admin lock signs that broader session out; a retained locked
      // cashier session survives an owner visit, an admin visit clears it.
      clearRememberedOwnerWorkspace();
      if (sessionRole === "super_admin") {
        clearCashierTerminalSession();
      }
      await signOutPlatformSession();
    }
    // Lock hides the cart for the same identity; an admin lock clears the
    // cashier session above, so its hidden cart goes too.
    lockTerminal({
      ownerKey:
        sessionRole === "client" && terminalSession?.cashierId
          ? `cashier:${terminalSession.cashierId}`
          : sessionRole === "shop_owner"
            ? `owner:${activeClientId}`
            : undefined,
      clearLockedCart: sessionRole === "super_admin"
    });
    setActiveView("pos");
  };

  const logoutTerminal = async () => {
    clearRememberedOwnerWorkspace();
    clearCashierTerminalSession();
    await signOutPlatformSession();
    // Logout is a handover: the hidden cart never passes to the next cashier.
    lockTerminal({ clearLockedCart: true });
    setActiveView("pos");
  };

  const refreshManagerTerminalCatalog = async () => {
    if (!canProcessReturns || !terminalSession?.token || !isSupabaseUuid(activeStoreId)) {
      return;
    }
    const result = await listTerminalStoreProducts(activeStoreId, terminalSession.token);
    if (result.products) {
      setProductsForActiveTenant(result.products, "cashier");
    }
  };

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark">
            <ReceiptText size={24} />
          </div>
          <div>
            <strong>NexaMint POS</strong>
            <span>{storeName} · {cashierName}</span>
          </div>
        </div>

        <div className="topbar-actions">
          {sessionRole === "super_admin" ? (
            <span className="preset-select" aria-label={t("app.platformAdmin")}>
              <ShieldCheck size={16} />
              <span>{t("app.platformAdmin")}</span>
            </span>
          ) : sessionRole === "shop_owner" ? (
            <label className="preset-select branch-select">
              <Building2 size={16} />
              <select value={activeBranch?.id ?? ""} onChange={(event) => changeOwnerBranch(event.target.value)}>
                {branches.filter((branch) => branch.isActive).map((branch) => (
                  <option key={branch.id} value={branch.id}>
                    {branch.name}{branch.code ? ` (${branch.code})` : ""}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span className="preset-select" aria-label={t("app.assignedBranch")}>
              <Building2 size={16} />
              <span>{terminalSession?.branchName ?? selectedPreset?.name ?? t("app.assignedBranch")}</span>
            </span>
          )}

          <LanguageToggle />
          <OnlineStatus forceOffline={forceOffline} lastSyncedAt={catalogSync.lastSyncedAt} realtimeMode={sessionRole === "super_admin" ? undefined : realtimeMode} />

          <button className="quick-calculator-trigger" type="button" onClick={() => setCalculatorOpen(true)} aria-label={t("app.openCalculator")} title={t("app.calculator")}>
            <Calculator size={18} />
            <span>{t("app.calculator")}</span>
          </button>

          <button
            className={`icon-toggle ${forceOffline ? "active" : ""}`}
            type="button"
            onClick={() => setForceOffline(!forceOffline)}
            title={t("app.toggleOfflineMode")} aria-label={t("app.toggleOfflineMode")}
          >
            <CloudOff size={18} />
          </button>
          <button className="icon-toggle" type="button" onClick={() => void lockOnly()} title={t("app.lockTerminal")} aria-label={t("app.lockTerminal")}>
            <LockKeyhole size={18} />
          </button>
          <button className="icon-toggle" type="button" onClick={() => void logoutTerminal()} title={t("app.logoutTerminal")} aria-label={t("app.logoutTerminal")}>
            <LogOut size={18} />
          </button>
        </div>
      </header>

      {clockSkew && (
        <div className="clock-skew-banner" role="alert">
          <CircleAlert size={20} />
          <div>
            <strong>
              {t(clockSkew.deviceAhead ? "clock.skewAhead" : "clock.skewBehind", {
                minutes: clockSkew.skewMinutes
              })}
            </strong>
            <span>{t("clock.skewHint")}</span>
          </div>
          <button type="button" onClick={() => setClockSkew(null)}>
            {t("clock.dismiss")}
          </button>
        </div>
      )}

      <div className="app-frame">
        <aside className="side-nav" aria-label={t("common.workspaceNavigation")}>
          <div className="side-card">
            <span>{t("app.activeShop")}</span>
            <strong>{storeName}</strong>
            <small>
              {sessionRole === "super_admin"
                ? t("app.platformAdmin")
                : `${activeBranch?.name ?? t("app.mainBranch")} · ${sessionRole === "shop_owner" ? t("app.shopOwner") : terminalSession?.cashierRole === "manager" ? t("app.managerTerminal") : t("app.cashierTerminal")}`}
            </small>
          </div>

          <nav className="nav-tabs" aria-label={t("common.mainNavigation")}>
            {navItems.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  className={visibleView === item.id ? "active" : ""}
                  type="button"
                  onClick={() => setActiveView(item.id)}
                >
                  <Icon size={18} />
                  <span className="nav-label-long">{t(item.labelKey)}</span>
                  <span className="nav-label-short">
                    {t(item.labelKey.replace("nav.", "navShort.") as StringKey)}
                  </span>
                  {item.id === "orders" && heldOrderCount > 0 && (
                    <span className="nav-badge" aria-label={`${heldOrderCount}`}>{heldOrderCount}</span>
                  )}
                </button>
              );
            })}
          </nav>

          {sessionRole === "super_admin" && (
            <div className="side-modules">
              <span>{t("app.enabledWorkflows")}</span>
              <ModuleStrip />
            </div>
          )}
        </aside>

        <section className="workspace-panel">
          <section className="workspace-header">
            <div>
              <p>{currentMeta.eyebrow}</p>
              <h1>{currentMeta.title}</h1>
              <span>{currentMeta.description}</span>
            </div>
            <div className="workspace-metrics" aria-label={t("app.total")}>
              <div>
                <span>{t("app.cart")}</span>
                <strong>{cart.length}</strong>
              </div>
              <div>
                <span>{t("app.total")}</span>
                <strong>{formatMoney(totals.total)}</strong>
              </div>
              <div>
                <span>{sessionRole === "super_admin" ? t("app.clients") : t("app.products")}</span>
                <strong>{sessionRole === "super_admin" ? clients.length : productCount}</strong>
              </div>
            </div>
            {visibleView === "pos" && (
              <CheckoutActions
                className="desktop-checkout-actions"
                canScan={enabledModules.includes("camera_scan")}
                cartCount={cart.length}
                total={totals.total}
                canQueue={enabledModules.includes("open_orders")}
                onOpenQueue={() => setActiveView("orders")}
                onOpenScanner={() => {
                  primeScanSound();
                  setScannerOpen(true);
                }}
                onOpenPayment={() => setPaymentOpen(true)}
              />
            )}
          </section>

          {visibleView === "pos" && (
            <CheckoutActions
              className="floating-actions mobile-checkout-actions"
              canScan={enabledModules.includes("camera_scan")}
              cartCount={cart.length}
              total={totals.total}
              canQueue={enabledModules.includes("open_orders")}
              onOpenQueue={() => setActiveView("orders")}
              onOpenScanner={() => {
                primeScanSound();
                setScannerOpen(true);
              }}
              onOpenPayment={() => setPaymentOpen(true)}
            />
          )}

          <div className="workspace-content">
            <PanelErrorBoundary resetKey={visibleView}>
            <Suspense fallback={<div className="view-loading">{t("common.loadingWorkspace")}</div>}>
              {sessionRole === "super_admin" && visibleView === "admin" && (
                <OwnerAdminPanel />
              )}
              {visibleView === "pos" && <DashboardView onScan={handleScan} onHoldOrder={holdCurrentOrder} />}
              {visibleView === "orders" && <OpenOrdersPanel onResume={() => setActiveView("pos")} />}
              {visibleView === "shifts" && (
                <CashShiftsDashboard
                  storeId={activeStoreId}
                  branchId={sessionRole === "shop_owner" ? activeBranch?.id : terminalSession?.branchId}
                  terminalToken={terminalSession?.token}
                />
              )}
              {visibleView === "products" && <ProductManager />}
              {visibleView === "inventory" && <InventoryDashboard />}
              {visibleView === "reports" && <ReportsDashboard />}
              {visibleView === "financial" && <FinancialManagementPanelLazy />}
              {visibleView === "tools" && <BusinessToolsPanelLazy />}
              {visibleView === "returns" && <ReturnsPanel onCompleted={() => void refreshManagerTerminalCatalog()} />}
              {visibleView === "team" && <StaffManager />}
              {visibleView === "activity" && <OwnerActivityPanel />}
              {visibleView === "branches" && <BranchManager onChanged={() => void refreshOwnerBranchData()} />}
              {visibleView === "settings" && <ShopSettingsPanel />}
              {visibleView === "sync" && <OfflineSyncPanel />}
            </Suspense>
            </PanelErrorBoundary>
          </div>
        </section>
      </div>

      {visibleView === "pos" && scannerOpen && (
        <Suspense fallback={null}>
          <ScannerModal
            open
            onClose={() => setScannerOpen(false)}
            onScan={handleScan}
            continuous
            cartSummary={{
              itemCount: cart.reduce((sum, item) => sum + item.quantity, 0),
              totalLabel: formatMoney(totals.total),
              lastItemName: cart[cart.length - 1]?.productName,
              lastItemQuantity:
                cart.length > 0 ? String(Math.round(cart[cart.length - 1].quantity * 1000) / 1000) : undefined
            }}
          />
        </Suspense>
      )}
      {paymentOpen && (
        <Suspense fallback={null}>
          <PaymentModal open onClose={() => setPaymentOpen(false)} />
        </Suspense>
      )}
      {calculatorOpen && (
        <Suspense fallback={null}>
          <QuickCalculator open onClose={() => setCalculatorOpen(false)} />
        </Suspense>
      )}

      {toast && (
        <div className="toast" role="status">
          <CheckCircle2 size={18} />
          {toast}
        </div>
      )}

    </main>
  );
}

export default App;
