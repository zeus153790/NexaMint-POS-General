import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BadgeDollarSign,
  BarChart3,
  Boxes,
  Building2,
  Camera,
  CheckCircle2,
  CloudOff,
  MonitorSmartphone,
  PackageSearch,
  ReceiptText,
  Settings,
  LockKeyhole,
  ShieldCheck,
  ShoppingCart,
  Wifi,
  WifiOff
} from "lucide-react";
import { CartPanel } from "./components/CartPanel";
import { InventoryDashboard } from "./components/InventoryDashboard";
import { LockScreen } from "./components/LockScreen";
import { OfflineSyncPanel } from "./components/OfflineSyncPanel";
import { OwnerAdminPanel } from "./components/OwnerAdminPanel";
import { PaymentModal } from "./components/PaymentModal";
import { ProductGrid } from "./components/ProductGrid";
import { ProductManager } from "./components/ProductManager";
import { ReportsDashboard } from "./components/ReportsDashboard";
import { ScannerModal } from "./components/ScannerModal";
import { SettingsPanel } from "./components/SettingsPanel";
import { shopPresets } from "./data/presets";
import { useHardwareScanner } from "./hooks/useHardwareScanner";
import { signOutPlatformSession } from "./services/platformClientService";
import { calculateCartTotals, usePOSStore } from "./stores/posStore";
import type { CartItem, PosModule } from "./types/pos";
import { formatMoney } from "./utils/currency";
import { playScanSound, primeScanSound } from "./utils/scanSound";

type View = "admin" | "pos" | "products" | "inventory" | "reports" | "settings" | "sync";
type NavItem = { id: View; label: string; icon: typeof ShoppingCart; module?: PosModule };

const moduleLabels: Record<PosModule, string> = {
  manual_sales: "Manual",
  camera_scan: "Camera",
  hardware_scan: "Scanner",
  companion_scanner: "Phone Link",
  variants: "Variants",
  batch_expiry: "Batch/Expiry",
  serial_warranty: "Serial/Warranty",
  counters: "Counters",
  loyalty: "Loyalty",
  suppliers: "Suppliers",
  promotions: "Promos",
  reports: "Reports",
  multi_branch: "Branches",
  browser_print: "Browser Print",
  escpos_print: "ESC/POS"
};

const clientNavItems: NavItem[] = [
  { id: "pos", label: "Sell", icon: ShoppingCart },
  { id: "products", label: "Products", icon: PackageSearch },
  { id: "inventory", label: "Stock", icon: Boxes },
  { id: "reports", label: "Reports", icon: BarChart3, module: "reports" },
  { id: "sync", label: "Offline", icon: CloudOff }
];

const adminNavItem: NavItem = {
  id: "admin",
  label: "Owner Admin",
  icon: ShieldCheck
};

const superAdminNavItems: NavItem[] = [
  adminNavItem,
  ...clientNavItems,
  { id: "settings", label: "Modules", icon: Settings }
];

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
    description: "Receive stock, adjust quantities, and review movement history for this shop only."
  },
  reports: {
    eyebrow: "Owner reports",
    title: "Reports",
    description: "Track real revenue, cost of goods, margins, top products, and inventory health."
  },
  sync: {
    eyebrow: "Offline queue",
    title: "Offline Queue",
    description: "Keep transactions ready for Supabase when internet returns."
  },
  settings: {
    eyebrow: "Configuration",
    title: "Module Setup",
    description: "Turn workflows on or off for the active shop without changing code."
  }
};

function cartChanged(before: CartItem[], after: CartItem[]) {
  if (before.length !== after.length) {
    return true;
  }

  const beforeQuantities = new Map(before.map((item) => [item.lineId, item.quantity]));
  return after.some((item) => beforeQuantities.get(item.lineId) !== item.quantity);
}

function OnlineStatus({ forceOffline }: { forceOffline: boolean }) {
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
    <span className={`status-pill ${effectiveOnline ? "online" : "offline"}`}>
      <Icon size={16} />
      {effectiveOnline ? "Online" : "Offline"}
    </span>
  );
}

function ModuleStrip() {
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const modules = enabledModules.slice(0, 8);

  return (
    <div className="module-strip" aria-label="Enabled modules">
      {modules.map((module) => (
        <span key={module}>{moduleLabels[module]}</span>
      ))}
    </div>
  );
}

function DashboardView({ onScan }: { onScan: (code: string) => void }) {
  const cart = usePOSStore((state) => state.cart);
  const discount = usePOSStore((state) => state.discount);
  const taxRate = usePOSStore((state) => state.taxRate);
  const totals = useMemo(() => calculateCartTotals(cart, discount, taxRate), [cart, discount, taxRate]);

  return (
    <div className="pos-layout">
      <section className="workbench">
        <ProductGrid onScan={onScan} />
      </section>
      <aside className="cart-rail">
        <CartPanel totals={totals} />
      </aside>
    </div>
  );
}

function CompanionScannerCard() {
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const isEnabled = enabledModules.includes("companion_scanner");

  if (!isEnabled) {
    return null;
  }

  return (
    <section className="companion-card">
      <MonitorSmartphone size={20} />
      <div>
        <strong>Companion scanner</strong>
        <span>Session code: POS-7421</span>
      </div>
    </section>
  );
}

function App() {
  const [activeView, setActiveView] = useState<View>("pos");
  const [scannerOpen, setScannerOpen] = useState(false);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [toast, setToast] = useState("");
  const isUnlocked = usePOSStore((state) => state.isUnlocked);
  const selectedPresetId = usePOSStore((state) => state.selectedPresetId);
  const setPreset = usePOSStore((state) => state.setPreset);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const addByScannedCode = usePOSStore((state) => state.addByScannedCode);
  const cart = usePOSStore((state) => state.cart);
  const productCount = usePOSStore((state) => state.products.length);
  const forceOffline = usePOSStore((state) => state.forceOffline);
  const setForceOffline = usePOSStore((state) => state.setForceOffline);
  const lockTerminal = usePOSStore((state) => state.lockTerminal);
  const storeName = usePOSStore((state) => state.storeName);
  const cashierName = usePOSStore((state) => state.cashierName);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const discount = usePOSStore((state) => state.discount);
  const taxRate = usePOSStore((state) => state.taxRate);
  const totals = calculateCartTotals(cart, discount, taxRate);
  const visibleView = sessionRole === "client" && (activeView === "admin" || activeView === "settings") ? "pos" : activeView;

  const scanEnabled = visibleView === "pos" && enabledModules.includes("hardware_scan");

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
    setToast(
      wasAdded
        ? `${product?.name ?? "Item"} added`
        : product
          ? `${product.name} stock is not available`
          : `No product for ${code}`
    );
    window.setTimeout(() => setToast(""), 2200);
  }, [addByScannedCode]);

  useHardwareScanner({
    enabled: scanEnabled,
    onScan: handleScan
  });

  useEffect(() => {
    if (!isUnlocked && activeView !== "pos") {
      setActiveView("pos");
      return;
    }

    if (isUnlocked && sessionRole === "super_admin" && activeView !== "admin") {
      setActiveView("admin");
      return;
    }

    if (isUnlocked && sessionRole === "client" && (activeView === "admin" || activeView === "settings")) {
      setActiveView("pos");
    }
  }, [activeView, isUnlocked, sessionRole]);

  if (!isUnlocked) {
    return <LockScreen />;
  }

  const navItems = (sessionRole === "super_admin" ? superAdminNavItems : clientNavItems).filter(
    (item) => item.id === "admin" || !item.module || enabledModules.includes(item.module)
  );
  const selectedPreset = shopPresets.find((preset) => preset.id === selectedPresetId);
  const currentMeta = viewMeta[visibleView];
  const lockAndSignOut = async () => {
    if (sessionRole === "super_admin") {
      await signOutPlatformSession();
    }
    lockTerminal();
    setActiveView("pos");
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
            <label className="preset-select">
              <Building2 size={16} />
              <select value={selectedPresetId} onChange={(event) => setPreset(event.target.value)}>
                {shopPresets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span className="preset-select" aria-label="Shop preset">
              <Building2 size={16} />
              <span>{selectedPreset?.name ?? "Shop preset"}</span>
            </span>
          )}

          <OnlineStatus forceOffline={forceOffline} />

          <button
            className={`icon-toggle ${forceOffline ? "active" : ""}`}
            type="button"
            onClick={() => setForceOffline(!forceOffline)}
            title="Toggle offline selling mode"
          >
            <CloudOff size={18} />
          </button>
          <button className="icon-toggle" type="button" onClick={() => void lockAndSignOut()} title="Lock terminal">
            <LockKeyhole size={18} />
          </button>
        </div>
      </header>

      <div className="app-frame">
        <aside className="side-nav" aria-label="Workspace navigation">
          <div className="side-card">
            <span>Active shop</span>
            <strong>{storeName}</strong>
            <small>{selectedPreset?.name ?? "Custom shop"} · {sessionRole === "super_admin" ? "Owner admin" : "Client"}</small>
          </div>

          <nav className="nav-tabs" aria-label="Main navigation">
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
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          {sessionRole === "super_admin" && (
            <div className="side-modules">
              <span>Enabled workflows</span>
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
            <div className="workspace-metrics" aria-label="Current sale totals">
              <div>
                <span>Cart</span>
                <strong>{cart.length}</strong>
              </div>
              <div>
                <span>Total</span>
                <strong>{formatMoney(totals.total)}</strong>
              </div>
              <div>
                <span>{sessionRole === "super_admin" ? "Modules" : "Products"}</span>
                <strong>{sessionRole === "super_admin" ? enabledModules.length : productCount}</strong>
              </div>
            </div>
          </section>

          <CompanionScannerCard />

          {visibleView === "pos" && (
            <div className="floating-actions" aria-label="Primary actions">
              {enabledModules.includes("camera_scan") && (
                <button
                  type="button"
                  onClick={() => {
                    primeScanSound();
                    setScannerOpen(true);
                  }}
                  title="Open camera scanner"
                >
                  <Camera size={20} />
                  Scan
                </button>
              )}
              <button
                type="button"
                onClick={() => setPaymentOpen(true)}
                disabled={cart.length === 0}
                title="Take payment and print receipt"
                aria-label={`Pay ${formatMoney(totals.total)}`}
              >
                <BadgeDollarSign size={20} />
                <span className="primary-action-copy">
                  <span>Pay</span>
                  <strong>{formatMoney(totals.total)}</strong>
                </span>
              </button>
            </div>
          )}

          <div className="workspace-content">
            {sessionRole === "super_admin" && visibleView === "admin" && (
              <OwnerAdminPanel onOpenClient={() => setActiveView("pos")} />
            )}
            {visibleView === "pos" && <DashboardView onScan={handleScan} />}
            {visibleView === "products" && <ProductManager />}
            {visibleView === "inventory" && <InventoryDashboard />}
            {visibleView === "reports" && <ReportsDashboard />}
            {visibleView === "sync" && <OfflineSyncPanel />}
            {visibleView === "settings" && <SettingsPanel />}
          </div>
        </section>
      </div>

      <ScannerModal
        open={visibleView === "pos" && scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScan={handleScan}
        continuous
      />
      <PaymentModal open={paymentOpen} onClose={() => setPaymentOpen(false)} />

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
