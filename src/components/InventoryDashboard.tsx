import { Boxes, Camera, ClipboardCheck, Download, PackageMinus, PackagePlus, Plus, Search, Trash2, TrendingUp } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../i18n/language";
import type { StringKey, Translator } from "../i18n/strings";
import { isSupabaseUuid } from "../services/catalogService";
import { listStoreSuppliers } from "../services/myanmarRetailService";
import { queueCatalogOperation } from "../services/offlineQueue";
import { getStockReconciliation, receiveStockBatch, reconcileStockDerivation, updateExpirySettings, type StockDriftRow } from "../services/ownerOpsService";
import { isSupabaseConfigured } from "../services/supabase";
import { syncQueuedCatalogOperations } from "../services/syncService";
import { usePOSStore } from "../stores/posStore";
import type { InventoryMovement, Product, Supplier } from "../types/pos";
import { formatDateTime, formatMoney, yangonBusinessDate } from "../utils/currency";
import {
  DEFAULT_EXPIRY_ALERT_DAYS,
  expiryReportRows,
  reorderRows
} from "../utils/expiry";
import { serializeCsv } from "../utils/productCsv";
import { rankProductMatches } from "../utils/productSearch";
import { scannedCodeCandidates, scannedCodeMatches } from "../utils/scanner";
import { localizeServiceError } from "../utils/serviceErrors";

const ScannerModal = lazy(async () => ({ default: (await import("./ScannerModal")).ScannerModal }));

type InventoryOperation = "receive" | "count" | "write_off";

const writeOffReasonOptions: Array<{ value: string; labelKey: StringKey }> = [
  { value: "Damaged", labelKey: "stock.reasonDamaged" },
  { value: "Expired", labelKey: "stock.reasonExpired" },
  { value: "Lost", labelKey: "stock.reasonLost" },
  { value: "Personal use", labelKey: "stock.reasonPersonalUse" },
  { value: "Other", labelKey: "payout.catOther" }
];

function movementTypeLabel(type: InventoryMovement["movementType"], t: Translator) {
  const labels: Record<InventoryMovement["movementType"], StringKey> = {
    receive: "stock.movementReceive",
    adjustment: "stock.movementAdjustment",
    sale: "stock.movementSale",
    return: "stock.movementReturn",
    transfer: "stock.movementTransfer"
  };
  return t(labels[type]);
}

function numberFromInput(value: string) {
  if (!value.trim()) return Number.NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

interface ReceiveLine {
  key: string;
  productId: string;
  quantity: string;
  unitCost: string;
  expiryDate: string;
  batchNumber: string;
  unit: "base" | "pack";
  variantId: string;
}

function emptyLine(): ReceiveLine {
  return { key: crypto.randomUUID(), productId: "", quantity: "", unitCost: "", expiryDate: "", batchNumber: "", unit: "base", variantId: "" };
}

/** Search/scan product picker that scales past a native select (U3). */
function ProductPicker({
  products,
  value,
  onPick,
  disabled
}: {
  products: Product[];
  value: string;
  onPick: (product: Product) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [scanOpen, setScanOpen] = useState(false);
  const selected = products.find((product) => product.id === value);
  const matches = useMemo(
    () => (query.trim() ? rankProductMatches(products, query).slice(0, 8) : []),
    [products, query]
  );
  const pick = (product: Product) => {
    onPick(product);
    setQuery("");
  };
  const handleScan = (code: string) => {
    const candidates = scannedCodeCandidates(code);
    const product = products.find(
      (item) =>
        item.isActive !== false &&
        (scannedCodeMatches(item.barcode, candidates) ||
          scannedCodeMatches(item.qrCode, candidates) ||
          scannedCodeMatches(item.sku, candidates))
    );
    if (product) pick(product);
    else setQuery(code);
  };
  return (
    <div className="product-picker">
      <div className="product-picker-row">
        <Search size={16} />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={selected ? `${selected.name} · ${selected.sku}` : t("stock.searchProduct")}
          disabled={disabled}
          aria-label={t("stock.searchProduct")}
        />
        <button type="button" onClick={() => setScanOpen(true)} disabled={disabled} title={t("stock.scanProduct")} aria-label={t("stock.scanProduct")}>
          <Camera size={16} />
        </button>
      </div>
      {query.trim() && (
        <div className="product-picker-results">
          {matches.length ? (
            matches.map((product) => (
              <button key={product.id} type="button" onClick={() => pick(product)}>
                <strong>{product.name}</strong>
                <span>{product.sku} · {product.stock} · {formatMoney(product.price)}</span>
              </button>
            ))
          ) : (
            <p className="empty-note">{t("stock.noProductMatch")}</p>
          )}
        </div>
      )}
      {scanOpen && (
        <Suspense fallback={null}>
          <ScannerModal open={scanOpen} onClose={() => setScanOpen(false)} onScan={handleScan} />
        </Suspense>
      )}
    </div>
  );
}

export function InventoryDashboard() {
  const t = useT();
  const products = usePOSStore((state) => state.products);
  const inventoryMovements = usePOSStore((state) => state.inventoryMovements);
  const salesLedger = usePOSStore((state) => state.salesLedger);
  const adjustStock = usePOSStore((state) => state.adjustStock);
  const receiveStock = usePOSStore((state) => state.receiveStock);
  const countStock = usePOSStore((state) => state.countStock);
  const forceOffline = usePOSStore((state) => state.forceOffline);
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const activeClient = useMemo(() => clients.find((client) => client.id === activeClientId), [activeClientId, clients]);
  const storeId = activeClient?.storeId ?? "";
  const remoteStore = isSupabaseConfigured && isSupabaseUuid(storeId);
  const today = yangonBusinessDate();
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [supplierId, setSupplierId] = useState("");
  const [operation, setOperation] = useState<InventoryOperation>("receive");
  const [selectedProductId, setSelectedProductId] = useState(products[0]?.id ?? "");
  const [lines, setLines] = useState<ReceiveLine[]>([emptyLine()]);
  const [quantity, setQuantity] = useState("");
  const [reference, setReference] = useState("");
  const [onCredit, setOnCredit] = useState(false);
  const [paidNow, setPaidNow] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [driftRows, setDriftRows] = useState<StockDriftRow[]>([]);
  const [driftBusy, setDriftBusy] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submissionInFlightRef = useRef(false);
  const selectedProduct = products.find((product) => product.id === selectedProductId) ?? products[0];
  const selectedSupplier = suppliers.find((supplier) => supplier.id === supplierId);

  const [alertDays, setAlertDays] = useState<number>(() => {
    const stored = Number(localStorage.getItem("nexamint-expiry-alert-days"));
    return Number.isFinite(stored) && stored > 0 ? stored : DEFAULT_EXPIRY_ALERT_DAYS;
  });
  const [expiryPolicy, setExpiryPolicy] = useState<"block" | "manager_override">(
    () => (localStorage.getItem("nexamint-expired-sale-policy") === "manager_override" ? "manager_override" : "block")
  );
  useEffect(() => {
    const fromCatalog = products.find((product) => product.expiryAlertDays !== undefined);
    if (fromCatalog?.expiryAlertDays) setAlertDays(fromCatalog.expiryAlertDays);
    if (fromCatalog?.expiredSalePolicy) setExpiryPolicy(fromCatalog.expiredSalePolicy);
    // Only seed from the first catalog load; owner edits win afterwards.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [products.length > 0]);

  // Batch B F7: surface stock derivation drift (variant/product/branch
  // sums) instead of letting it silently block variant sales.
  useEffect(() => {
    let cancelled = false;
    if (!remoteStore) {
      setDriftRows([]);
      return;
    }
    void getStockReconciliation(storeId).then((result) => {
      if (!cancelled && result.rows) setDriftRows(result.rows);
    });
    return () => {
      cancelled = true;
    };
  }, [remoteStore, storeId]);

  const repairDrift = async () => {
    if (driftBusy || !driftRows.length) return;
    if (!window.confirm(t("stock.driftRepairConfirm", { count: driftRows.length }))) return;
    setDriftBusy(true);
    try {
      const result = await reconcileStockDerivation(storeId);
      if (result.error) {
        setNote(localizeServiceError(t, result.error) ?? result.error);
        return;
      }
      const refreshed = await getStockReconciliation(storeId);
      setDriftRows(refreshed.rows ?? []);
      setNote(t("stock.driftRepaired", { count: result.fixed ?? 0 }));
      window.dispatchEvent(new Event("nexamint:remote-data-synced"));
    } finally {
      setDriftBusy(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    if (!remoteStore) {
      setSuppliers([]);
      setSupplierId("");
      return;
    }
    void listStoreSuppliers(storeId).then((result) => {
      if (!cancelled && result.suppliers) {
        setSuppliers(result.suppliers.filter((supplier) => supplier.isActive));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [remoteStore, storeId]);

  const totals = useMemo(() => {
    const totalStock = products.reduce((sum, product) => sum + Math.max(0, product.stock), 0);
    const inventoryCost = products.reduce((sum, product) => sum + product.stock * product.cost, 0);
    const inventoryRetail = products.reduce((sum, product) => sum + product.stock * product.price, 0);
    const lowStock = products.filter((product) => product.stock > 0 && product.stock <= product.lowStockThreshold);
    const outOfStock = products.filter((product) => product.stock <= 0);
    return {
      totalStock,
      inventoryCost,
      inventoryRetail,
      potentialGrossProfit: inventoryRetail - inventoryCost,
      stockMargin: inventoryRetail > 0 ? Math.round(((inventoryRetail - inventoryCost) / inventoryRetail) * 100) : 0,
      lowStock,
      outOfStock
    };
  }, [products]);

  const profitByProduct = useMemo(() => {
    const map = new Map<string, { name: string; quantity: number; revenue: number; profit: number }>();
    for (const entry of salesLedger) {
      const current = map.get(entry.productId) ?? { name: entry.productName, quantity: 0, revenue: 0, profit: 0 };
      current.quantity += entry.quantity;
      current.revenue += entry.revenue;
      current.profit += entry.grossProfit;
      map.set(entry.productId, current);
    }
    return Array.from(map.values()).sort((a, b) => b.profit - a.profit).slice(0, 6);
  }, [salesLedger]);

  const expiryRows = useMemo(() => expiryReportRows(products, today, alertDays), [products, today, alertDays]);
  const reorder = useMemo(() => reorderRows(products, salesLedger, today), [products, salesLedger, today]);
  const inputQuantity = numberFromInput(quantity);
  const countDelta = selectedProduct && Number.isFinite(inputQuantity) ? inputQuantity - selectedProduct.stock : 0;
  const receiveTotal = lines.reduce((sum, line) => {
    const qty = numberFromInput(line.quantity);
    const cost = numberFromInput(line.unitCost);
    return Number.isFinite(qty) && Number.isFinite(cost) ? sum + qty * cost : sum;
  }, 0);
  const filledLines = lines.filter((line) => line.productId || line.quantity || line.unitCost);

  const queueMovement = async (movement: InventoryMovement) => {
    await queueCatalogOperation({
      localId: `${movement.movementType === "receive" ? "receipt" : "movement"}:${movement.id}`,
      storeId: movement.storeId ?? storeId,
      operation: movement.movementType === "receive" ? "stock_receive" : "inventory_movement",
      payload: movement,
      createdAt: movement.createdAt,
      syncStatus: "queued"
    });
  };

  const syncIfOnline = async () => {
    if (!remoteStore || forceOffline || !navigator.onLine) return false;
    const result = await syncQueuedCatalogOperations(storeId);
    return !result.failed && !result.skippedReason;
  };

  const queuePayableIfCredit = async (total: number) => {
    if (!onCredit || !remoteStore || !supplierId) return "";
    const paid = Math.min(total, Math.max(0, numberFromInput(paidNow) || 0));
    const owed = Math.round((total - paid) * 100) / 100;
    if (owed <= 0 && paid <= 0) return "";
    const clientEntryId = crypto.randomUUID();
    await queueCatalogOperation({
      localId: `payable:${clientEntryId}`,
      storeId,
      operation: "supplier_payable",
      payload: {
        supplierId,
        amount: total,
        paidNow: paid,
        paidMethod: "cash",
        dueDate: dueDate || undefined,
        reference: reference.trim() || undefined,
        note: reason.trim() || undefined,
        clientEntryId
      },
      createdAt: new Date().toISOString(),
      syncStatus: "queued"
    });
    await syncIfOnline();
    return ` ${t("stock.payableQueued", { amount: formatMoney(owed), supplier: selectedSupplier?.name ?? "" })}`;
  };

  const submitReceive = async () => {
    const parsed = filledLines.map((line) => {
      const product = products.find((entry) => entry.id === line.productId);
      const packSize = line.unit === "pack" && product?.packSize ? product.packSize : 1;
      return {
        line,
        product,
        // Pack receiving converts to base units; cost per pack becomes
        // cost per base unit so weighted-average cost stays correct.
        qty: numberFromInput(line.quantity) * packSize,
        cost: numberFromInput(line.unitCost) / packSize,
        variantId: line.variantId || undefined
      };
    });
    if (!parsed.length || parsed.some((entry) => !entry.product || !Number.isFinite(entry.qty) || entry.qty <= 0 || !Number.isFinite(entry.cost) || entry.cost < 0)) {
      setNote(t("stock.invalidLine"));
      return;
    }
    if (onCredit && !supplierId) {
      setNote(t("stock.creditNeedsSupplier"));
      return;
    }
    const receiveTotalValue = parsed.reduce((sum, entry) => sum + entry.qty * entry.cost, 0);
    const hasLotData = parsed.some((entry) => entry.line.expiryDate || entry.line.batchNumber.trim());
    submissionInFlightRef.current = true;
    setIsSubmitting(true);
    try {
      // Online remote: one atomic batch RPC first. If expiry capture is not
      // available yet (U3 migration pending), stop with lines kept instead
      // of silently dropping expiry dates.
      if (remoteStore && !forceOffline && navigator.onLine) {
        const result = await receiveStockBatch({
          storeId,
          branchId: activeBranchId,
          supplierId: supplierId || undefined,
          reference: reference.trim() || undefined,
          note: reason.trim() || undefined,
          lines: parsed.map((entry) => ({
            movementId: crypto.randomUUID(),
            productId: entry.product!.id,
            variantId: entry.variantId,
            quantity: entry.qty,
            unitCost: entry.cost,
            expiryDate: entry.line.expiryDate || undefined,
            batchNumber: entry.line.batchNumber.trim() || undefined
          }))
        });
        if (result.error) {
          setNote(localizeServiceError(t, result.error) ?? result.error);
          return;
        }
        if (result.unavailable && hasLotData) {
          setNote(t("stock.expiryNeedsMigration"));
          return;
        }
        if (!result.unavailable) {
          for (const entry of parsed) {
            receiveStock(entry.product!.id, entry.qty, entry.cost, reason.trim() || "Supplier delivery",
              reference.trim(), supplierId || undefined, selectedSupplier?.name,
              { expiryDate: entry.line.expiryDate || undefined, batchNumber: entry.line.batchNumber.trim() || undefined });
          }
          const payableNote = await queuePayableIfCredit(receiveTotalValue);
          setLines([emptyLine()]);
          setReason("");
          setNote(t("stock.receiveBatchDone", { count: parsed.length }) + payableNote);
          return;
        }
        // Unavailable without lot data: fall through to per-line queue.
      }
      const movements: InventoryMovement[] = [];
      for (const entry of parsed) {
        const movement = receiveStock(entry.product!.id, entry.qty, entry.cost, reason.trim() || "Supplier delivery",
          reference.trim(), supplierId || undefined, selectedSupplier?.name,
          { expiryDate: entry.line.expiryDate || undefined, batchNumber: entry.line.batchNumber.trim() || undefined });
        if (movement) movements.push(entry.variantId ? { ...movement, variantId: entry.variantId } : movement);
      }
      if (remoteStore) {
        for (const movement of movements) await queueMovement(movement);
        const payableNote = await queuePayableIfCredit(receiveTotalValue);
        const synced = await syncIfOnline();
        setNote((synced
          ? t("stock.receiveBatchDone", { count: parsed.length })
          : t("stock.receiveBatchQueued", { count: parsed.length })) + payableNote);
      } else {
        setNote(t("stock.receiveBatchDone", { count: parsed.length }));
      }
      setLines([emptyLine()]);
      setReason("");
      // Supplier + reference intentionally retained for the next invoice.
    } finally {
      submissionInFlightRef.current = false;
      setIsSubmitting(false);
    }
  };

  const submitOperation = async () => {
    if (submissionInFlightRef.current || isSubmitting) return;
    if (operation === "receive") {
      await submitReceive();
      return;
    }
    if (!selectedProduct) {
      setNote(t("stock.createProductFirst"));
      return;
    }
    let actionLabel = t("stock.actionUpdated");
    if (operation === "count") {
      if (!Number.isFinite(inputQuantity) || inputQuantity < 0) { setNote(t("stock.enterCounted")); return; }
      if (inputQuantity === selectedProduct.stock) { setNote(t("stock.countMatches", { name: selectedProduct.name })); return; }
      if (!reason.trim()) { setNote(t("stock.countNoteRequired")); return; }
      actionLabel = t("stock.actionCounted", { name: selectedProduct.name, delta: `${countDelta > 0 ? "+" : ""}${countDelta}` });
    } else {
      if (!Number.isFinite(inputQuantity) || inputQuantity <= 0) { setNote(t("stock.enterWriteOffQty")); return; }
      if (inputQuantity > selectedProduct.stock) { setNote(t("stock.onlyAvailable", { count: selectedProduct.stock })); return; }
      if (!reason.trim()) { setNote(t("stock.writeOffReasonRequired")); return; }
      actionLabel = t("stock.actionWriteOff", { name: selectedProduct.name });
    }
    submissionInFlightRef.current = true;
    setIsSubmitting(true);
    setNote(t("stock.recordingNote"));
    try {
      const movement = operation === "count"
        ? countStock(selectedProduct.id, inputQuantity, reason.trim())
        : adjustStock(selectedProduct.id, -inputQuantity, reason.trim());
      if (!movement) { setNote(t("stock.updateFailed")); return; }
      if (remoteStore) {
        await queueMovement(movement);
        const synced = await syncIfOnline();
        setNote(synced ? t("stock.noteSynced", { action: actionLabel }) : t("stock.noteQueued", { action: actionLabel }));
      } else {
        setNote(t("stock.noteLocalOnly", { action: actionLabel }));
      }
      setQuantity("");
      setReason("");
    } finally {
      submissionInFlightRef.current = false;
      setIsSubmitting(false);
    }
  };

  const writeOffLot = async (product: Product, lotId: string, qty: number, expiryDate?: string) => {
    if (!window.confirm(t("expiry.writeOffConfirm", { quantity: qty, name: product.name, date: expiryDate ?? "" }))) return;
    const movement = adjustStock(product.id, -qty, "Expired", lotId);
    if (!movement) { setNote(t("stock.updateFailed")); return; }
    if (remoteStore) {
      await queueMovement(movement);
      const synced = await syncIfOnline();
      setNote(synced ? t("expiry.writeOffDone") : t("expiry.writeOffQueued"));
    } else {
      setNote(t("expiry.writeOffDone"));
    }
  };

  const saveExpirySettings = async () => {
    const days = Math.min(365, Math.max(1, Math.round(alertDays) || DEFAULT_EXPIRY_ALERT_DAYS));
    setAlertDays(days);
    localStorage.setItem("nexamint-expiry-alert-days", String(days));
    localStorage.setItem("nexamint-expired-sale-policy", expiryPolicy);
    const result = await updateExpirySettings({ storeId, alertDays: days, policy: expiryPolicy });
    setNote(result.error
      ? localizeServiceError(t, result.error) ?? result.error
      : result.unavailable ? t("expiry.settingsLocal") : t("expiry.settingsSaved"));
  };

  const downloadReorder = () => {
    const csv = serializeCsv([
      ["name", "sku", "barcode", "stock", "low_stock_threshold", "sold_30_days", "suggested_qty", "unit_cost"],
      ...reorder.map((row) => [
        row.product.name, row.product.sku, row.product.barcode ?? "", row.product.stock,
        row.product.lowStockThreshold, row.soldInWindow, row.suggestedQty, row.product.cost
      ])
    ]);
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `reorder-${today}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const updateLine = (key: string, patch: Partial<ReceiveLine>) =>
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...patch } : line)));

  return (
    <section className="inventory-shell">
      <section className="inventory-valuation" aria-labelledby="inventory-valuation-title">
        <header className="inventory-section-heading">
          <div>
            <span>{t("owner.inventoryHealth")}</span>
            <h2 id="inventory-valuation-title">{t("stock.valuationTitle")}</h2>
          </div>
          <p>{t("stock.valuationNote")}</p>
        </header>
        <div className="inventory-valuation-grid">
          <div><Boxes size={20} /><span>{t("owner.totalStockQuantity")}</span><strong>{totals.totalStock.toLocaleString("en-US")}</strong></div>
          <div><Boxes size={20} /><span>{t("owner.inventoryCostValue")}</span><strong title={t("stock.costValueTitle")}>{formatMoney(totals.inventoryCost)}</strong></div>
          <div><Boxes size={20} /><span>{t("owner.inventoryRetailValue")}</span><strong title={t("stock.retailValueTitle")}>{formatMoney(totals.inventoryRetail)}</strong></div>
          <div><TrendingUp size={20} /><span>{t("owner.potentialGrossProfit")}</span><strong title={t("stock.potentialTitle")}>{formatMoney(totals.potentialGrossProfit)}</strong></div>
          <div><TrendingUp size={20} /><span>{t("owner.stockMargin")}</span><strong title={t("stock.marginTitle")}>{totals.stockMargin}%</strong></div>
          <div><Boxes size={20} /><span>{t("owner.lowStock")}</span><strong>{totals.lowStock.length}</strong></div>
          <div><PackageMinus size={20} /><span>{t("sell.outOfStock")}</span><strong>{totals.outOfStock.length}</strong></div>
        </div>
      </section>

      {driftRows.length > 0 && (
        <p className="open-orders-notice" role="status">
          <PackageMinus size={17} />
          {t("stock.driftFound", {
            count: driftRows.length,
            names: driftRows.slice(0, 3).map((row) => row.productName).join(", ")
          })}
          <button type="button" className="secondary-action" onClick={() => void repairDrift()} disabled={driftBusy}>
            {t("stock.driftRepair")}
          </button>
        </p>
      )}

      <div className="inventory-grid inventory-operations-grid">
        <article className="inventory-panel inventory-operation-panel">
          <header>
            <PackagePlus size={20} />
            <strong>{t("stock.operations")}</strong>
          </header>
          <div className="inventory-operation-tabs" aria-label={t("stock.operationLabel")}>
            <button className={operation === "receive" ? "active" : ""} type="button" onClick={() => setOperation("receive")} disabled={isSubmitting}>
              <PackagePlus size={16} />{t("stock.receive")}
            </button>
            <button className={operation === "count" ? "active" : ""} type="button" onClick={() => setOperation("count")} disabled={isSubmitting}>
              <ClipboardCheck size={16} />{t("stock.count")}
            </button>
            <button className={operation === "write_off" ? "active" : ""} type="button" onClick={() => setOperation("write_off")} disabled={isSubmitting}>
              <PackageMinus size={16} />{t("stock.writeOff")}
            </button>
          </div>

          {operation === "receive" ? (
            <>
              <div className="inventory-operation-fields">
                <label>
                  <span>{t("owner.supplier")}</span>
                  <select value={supplierId} onChange={(event) => setSupplierId(event.target.value)} disabled={isSubmitting || !suppliers.length}>
                    <option value="">{t("stock.noSupplier")}</option>
                    {suppliers.map((supplier) => (
                      <option key={supplier.id} value={supplier.id}>{supplier.name}</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>{t("stock.invoiceRef")}</span>
                  <input value={reference} maxLength={120} onChange={(event) => setReference(event.target.value)} placeholder={t("stock.optionalReference")} disabled={isSubmitting} />
                </label>
              </div>
              <strong>{t("stock.receiveLines")}</strong>
              {lines.map((line) => (
                <div className="receive-line" key={line.key}>
                  <ProductPicker
                    products={products}
                    value={line.productId}
                    disabled={isSubmitting}
                    onPick={(product) => updateLine(line.key, {
                      productId: product.id,
                      unitCost: line.unitCost || String(product.cost || "")
                    })}
                  />
                  <div className="inventory-operation-fields">
                    <label>
                      <span>{t("stock.qtyReceived")}</span>
                      <input inputMode="decimal" type="number" min="0" step="any" value={line.quantity}
                        onChange={(event) => updateLine(line.key, { quantity: event.target.value })} disabled={isSubmitting} />
                    </label>
                    <label>
                      <span>{t("stock.unitCostPaid")}</span>
                      <input inputMode="decimal" type="number" min="0" step="any" value={line.unitCost}
                        onChange={(event) => updateLine(line.key, { unitCost: event.target.value })}
                        placeholder={t("stock.costPerUnit")} disabled={isSubmitting} />
                    </label>
                    <label>
                      <span>{t("stock.expiryDate")}</span>
                      <input type="date" value={line.expiryDate}
                        onChange={(event) => updateLine(line.key, { expiryDate: event.target.value })} disabled={isSubmitting} />
                    </label>
                    <label>
                      <span>{t("stock.batchNumber")}</span>
                      <input value={line.batchNumber} maxLength={80}
                        onChange={(event) => updateLine(line.key, { batchNumber: event.target.value })} disabled={isSubmitting} />
                    </label>
                    {(() => {
                      const lineProduct = products.find((entry) => entry.id === line.productId);
                      return (
                        <>
                          {lineProduct?.packSize ? (
                            <label>
                              <span>{t("stock.receiveUnit")}</span>
                              <select value={line.unit} onChange={(event) => updateLine(line.key, { unit: event.target.value as "base" | "pack" })} disabled={isSubmitting}>
                                <option value="base">{t("stock.unitBase")}</option>
                                <option value="pack">{lineProduct.packLabel ?? t("stock.unitPack")} ×{lineProduct.packSize}</option>
                              </select>
                            </label>
                          ) : null}
                          {lineProduct?.variants?.length ? (
                            <label>
                              <span>{t("stock.receiveVariant")}</span>
                              <select value={line.variantId} onChange={(event) => updateLine(line.key, { variantId: event.target.value })} disabled={isSubmitting}>
                                <option value="">—</option>
                                {lineProduct.variants.filter((variant) => variant.isActive !== false).map((variant) => (
                                  <option key={variant.id} value={variant.id}>{variant.label}</option>
                                ))}
                              </select>
                            </label>
                          ) : null}
                        </>
                      );
                    })()}
                  </div>
                  {lines.length > 1 && (
                    <button type="button" className="receive-line-remove" onClick={() => setLines((current) => current.filter((entry) => entry.key !== line.key))}
                      disabled={isSubmitting} title={t("stock.removeLine")} aria-label={t("stock.removeLine")}>
                      <Trash2 size={15} />
                    </button>
                  )}
                </div>
              ))}
              <button type="button" onClick={() => setLines((current) => [...current, emptyLine()])} disabled={isSubmitting}>
                <Plus size={16} />{t("stock.addLine")}
              </button>
              {lines.some((line) => line.expiryDate && line.expiryDate < today) && (
                <p className="inventory-operation-preview">{t("stock.expiryPastWarning")}</p>
              )}
              <p className="inventory-operation-preview">{t("stock.receiveTotal", { total: formatMoney(receiveTotal) })}</p>
              <label className="customer-active-toggle">
                <input type="checkbox" checked={onCredit} onChange={(event) => setOnCredit(event.target.checked)} disabled={isSubmitting} />
                {t("stock.onCredit")} — {t("stock.onCreditHint")}
              </label>
              {onCredit && (
                <div className="inventory-operation-fields">
                  <label>
                    <span>{t("stock.paidNow")}</span>
                    <input inputMode="numeric" value={paidNow} onChange={(event) => setPaidNow(event.target.value)} placeholder="0" disabled={isSubmitting} />
                  </label>
                  <label>
                    <span>{t("stock.dueDate")}</span>
                    <input type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} disabled={isSubmitting} />
                  </label>
                </div>
              )}
              <label className="inventory-note-field">
                <span>{t("payout.note")}</span>
                <input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)}
                  placeholder={t("stock.optionalNote")} disabled={isSubmitting} />
              </label>
            </>
          ) : (
            <>
              <label className="inventory-product-field">
                <span>{t("owner.product")}</span>
                <ProductPicker products={products} value={selectedProduct?.id ?? ""} disabled={isSubmitting}
                  onPick={(product) => setSelectedProductId(product.id)} />
              </label>
              {selectedProduct && (
                <div className="inventory-context">
                  <div><span>{t("stock.availableNow")}</span><strong>{selectedProduct.stock}</strong></div>
                  <div><span>{t("stock.currentCost")}</span><strong>{formatMoney(selectedProduct.cost)}</strong></div>
                  <div><span>{t("products.lowStockAlert")}</span><strong>{selectedProduct.lowStockThreshold}</strong></div>
                </div>
              )}
              <div className="inventory-operation-fields">
                <label>
                  <span>{operation === "count" ? t("stock.qtyCounted") : t("stock.qtyRemove")}</span>
                  <input inputMode="decimal" type="number" min="0" step="any" value={quantity}
                    onChange={(event) => setQuantity(event.target.value)}
                    placeholder={operation === "count" ? t("stock.countOnShelf") : "0"} disabled={isSubmitting} />
                </label>
                <label>
                  <span>{operation === "write_off" ? t("stock.writeOffReason") : t("stock.countNote")}</span>
                  <input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)}
                    placeholder={operation === "write_off" ? t("stock.writeOffWhy") : t("stock.countWhy")}
                    required aria-required disabled={isSubmitting} />
                </label>
              </div>
              {operation === "write_off" && (
                <div className="inventory-reason-presets" aria-label={t("stock.writeOffReason")}>
                  {writeOffReasonOptions.map((preset) => (
                    <button key={preset.value} type="button" className={reason === preset.value ? "active" : ""}
                      onClick={() => setReason(preset.value)} disabled={isSubmitting}>
                      {t(preset.labelKey)}
                    </button>
                  ))}
                </div>
              )}
              {selectedProduct && operation === "count" && Number.isFinite(inputQuantity) && inputQuantity >= 0 && (
                <p className="inventory-operation-preview">
                  {t("stock.countDifference", { delta: `${countDelta > 0 ? "+" : ""}${countDelta}` })}
                </p>
              )}
            </>
          )}

          <div className="inventory-actions">
            <button type="button" className="inventory-submit" onClick={() => void submitOperation()} disabled={isSubmitting || (operation !== "receive" && !selectedProduct)}>
              {operation === "receive" ? <PackagePlus size={18} /> : operation === "count" ? <ClipboardCheck size={18} /> : <PackageMinus size={18} />}
              {isSubmitting
                ? t("stock.recording")
                : operation === "receive"
                  ? t("stock.receiveAll", { count: Math.max(1, filledLines.length) })
                  : operation === "count" ? t("stock.postCount") : t("stock.recordWriteOff")}
            </button>
          </div>
          {note && <p className="admin-provision-note">{note}</p>}
        </article>

        <article className="inventory-panel">
          <header>
            <TrendingUp size={20} />
            <strong>{t("expiry.title")}</strong>
          </header>
          <p className="empty-note">{t("expiry.fefoGuide")}</p>
          <div className="inventory-operation-fields">
            <label>
              <span>{t("expiry.alertDays")}</span>
              <input type="number" min="1" max="365" step="1" value={alertDays}
                onChange={(event) => setAlertDays(Number(event.target.value))} />
            </label>
            <label>
              <span>{t("expiry.policy")}</span>
              <select value={expiryPolicy} onChange={(event) => setExpiryPolicy(event.target.value as "block" | "manager_override")}>
                <option value="block">{t("expiry.policyBlock")}</option>
                <option value="manager_override">{t("expiry.policyOverride")}</option>
              </select>
            </label>
          </div>
          <button type="button" onClick={() => void saveExpirySettings()}>{t("expiry.saveSettings")}</button>
          <div className="profit-list">
            {expiryRows.length ? (
              expiryRows.slice(0, 50).map((row) => (
                <div key={row.lot.id} className={row.status === "expired" ? "expiry-expired" : row.status === "near_expiry" ? "expiry-near" : ""}>
                  <span>{row.product.name}{row.lot.batchNumber ? ` · ${row.lot.batchNumber}` : ""}</span>
                  <strong>{row.lot.quantity} · {row.lot.expiryDate}</strong>
                  <small>
                    {row.status === "expired"
                      ? t("expiry.expired", { days: Math.abs(row.daysLeft ?? 0) })
                      : row.daysLeft === 0
                        ? t("expiry.expiresToday")
                        : t("expiry.daysLeft", { days: row.daysLeft ?? 0 })}
                    {" · "}{t("expiry.valueAtCost", { value: formatMoney(row.valueAtCost) })}
                  </small>
                  {row.status === "expired" && (
                    <button type="button" onClick={() => void writeOffLot(row.product, row.lot.id, row.lot.quantity, row.lot.expiryDate)}>
                      {t("expiry.writeOff")}
                    </button>
                  )}
                </div>
              ))
            ) : (
              <p className="empty-note">{t("expiry.none")}</p>
            )}
          </div>
        </article>

        <article className="inventory-panel">
          <header>
            <Boxes size={20} />
            <strong>{t("reorder.title")}</strong>
          </header>
          <div className="profit-list">
            {reorder.length ? (
              reorder.slice(0, 50).map((row) => (
                <div key={row.product.id}>
                  <span>{row.product.name}</span>
                  <strong>{row.product.stock} · {t("reorder.suggested", { quantity: row.suggestedQty })}</strong>
                  <small>{t("owner.alertAt", { count: row.product.lowStockThreshold })} · {t("reorder.soldWindow", { quantity: row.soldInWindow })}</small>
                </div>
              ))
            ) : (
              <p className="empty-note">{t("reorder.none")}</p>
            )}
          </div>
          {reorder.length > 0 && (
            <button type="button" onClick={downloadReorder}>
              <Download size={16} />{t("reorder.download")}
            </button>
          )}
        </article>

        <article className="inventory-panel">
          <header>
            <TrendingUp size={20} />
            <strong>{t("stock.topGrossProfit")}</strong>
          </header>
          <div className="profit-list">
            {profitByProduct.length ? (
              profitByProduct.map((item) => (
                <div key={item.name}>
                  <span>{item.name}</span>
                  <strong>{formatMoney(item.profit)}</strong>
                  <small>{t("stock.soldSales", { quantity: item.quantity, revenue: formatMoney(item.revenue) })}</small>
                </div>
              ))
            ) : (
              <p className="empty-note">{t("stock.noCompletedSales")}</p>
            )}
          </div>
        </article>
      </div>

      <div className="product-table">
        <table>
          <thead>
            <tr>
              <th>{t("owner.time")}</th>
              <th>{t("owner.product")}</th>
              <th>{t("stock.type")}</th>
              <th>{t("owner.qty")}</th>
              <th>{t("stock.receiptCost")}</th>
              <th>{t("stock.after")}</th>
              <th>{t("owner.reason")}</th>
              <th>{t("payout.reference")}</th>
            </tr>
          </thead>
          <tbody>
            {inventoryMovements.slice(0, 25).map((movement) => {
              const supplierName = movement.supplierName ?? suppliers.find((supplier) => supplier.id === movement.supplierId)?.name;
              return (
                <tr key={movement.id}>
                  <td>{formatDateTime(movement.createdAt)}</td>
                  <td>
                    <strong>{movement.productName}</strong>
                    <span>{movement.sku}{movement.expiryDate ? ` · ${movement.expiryDate}` : ""}{movement.batchNumber ? ` · ${movement.batchNumber}` : ""}</span>
                  </td>
                  <td>{movementTypeLabel(movement.movementType, t)}</td>
                  <td className={movement.quantityChange < 0 ? "table-low" : ""}>{movement.quantityChange > 0 ? "+" : ""}{movement.quantityChange}</td>
                  <td>{movement.movementType === "receive" ? formatMoney(movement.unitCost) : "--"}</td>
                  <td>{movement.quantityAfter}</td>
                  <td>
                    <strong>{movement.reason ?? ""}</strong>
                    {supplierName && <span>{supplierName}</span>}
                  </td>
                  <td>{movement.reference ?? ""}</td>
                </tr>
              );
            })}
            {!inventoryMovements.length && (
              <tr>
                <td colSpan={8} className="empty-note">{t("stock.activityEmpty")}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
