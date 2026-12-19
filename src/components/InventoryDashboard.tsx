import { Boxes, ClipboardCheck, PackageMinus, PackagePlus, TrendingUp } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../i18n/language";
import type { StringKey, Translator } from "../i18n/strings";
import { isSupabaseUuid } from "../services/catalogService";
import { listStoreSuppliers } from "../services/myanmarRetailService";
import { queueCatalogOperation } from "../services/offlineQueue";
import { isSupabaseConfigured } from "../services/supabase";
import { syncQueuedCatalogOperations } from "../services/syncService";
import { usePOSStore } from "../stores/posStore";
import type { InventoryMovement, Supplier } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

type InventoryOperation = "receive" | "count" | "write_off";

// The stored reason value stays canonical English (audit data); only the
// preset button label follows the terminal language.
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
  if (!value.trim()) {
    return Number.NaN;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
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
  const activeClient = useMemo(() => clients.find((client) => client.id === activeClientId), [activeClientId, clients]);
  const storeId = activeClient?.storeId ?? "";
  const remoteStore = isSupabaseConfigured && isSupabaseUuid(storeId);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [supplierId, setSupplierId] = useState("");
  const [operation, setOperation] = useState<InventoryOperation>("receive");
  const [selectedProductId, setSelectedProductId] = useState(products[0]?.id ?? "");
  const [quantity, setQuantity] = useState("");
  const [unitCost, setUnitCost] = useState("");
  const [reference, setReference] = useState("");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submissionInFlightRef = useRef(false);
  const selectedProduct = products.find((product) => product.id === selectedProductId) ?? products[0];
  const selectedSupplier = suppliers.find((supplier) => supplier.id === supplierId);

  useEffect(() => {
    let cancelled = false;
    if (!remoteStore) {
      setSuppliers([]);
      setSupplierId("");
      return;
    }
    void listStoreSuppliers(storeId).then((result) => {
      if (cancelled) {
        return;
      }
      if (result.suppliers) {
        setSuppliers(result.suppliers.filter((supplier) => supplier.isActive));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [remoteStore, storeId]);

  useEffect(() => {
    if (!products.length) {
      setSelectedProductId("");
      return;
    }
    if (!products.some((product) => product.id === selectedProductId)) {
      setSelectedProductId(products[0].id);
    }
  }, [products, selectedProductId]);

  const totals = useMemo(() => {
    // Product.stock is the branch's available base-unit quantity; variant stock
    // is already represented by that aggregate in the catalog service.
    const totalStock = products.reduce((sum, product) => sum + Math.max(0, product.stock), 0);
    const inventoryCost = products.reduce((sum, product) => sum + product.stock * product.cost, 0);
    const inventoryRetail = products.reduce((sum, product) => sum + product.stock * product.price, 0);
    const potentialGrossProfit = inventoryRetail - inventoryCost;
    const lowStock = products.filter((product) => product.stock > 0 && product.stock <= product.lowStockThreshold);
    const outOfStock = products.filter((product) => product.stock <= 0);
    return {
      totalStock,
      inventoryCost,
      inventoryRetail,
      potentialGrossProfit,
      stockMargin: inventoryRetail > 0 ? Math.round((potentialGrossProfit / inventoryRetail) * 100) : 0,
      lowStock,
      outOfStock
    };
  }, [products]);

  const profitByProduct = useMemo(() => {
    const map = new Map<string, { name: string; quantity: number; revenue: number; profit: number }>();
    for (const entry of salesLedger) {
      const current = map.get(entry.productId) ?? {
        name: entry.productName,
        quantity: 0,
        revenue: 0,
        profit: 0
      };
      current.quantity += entry.quantity;
      current.revenue += entry.revenue;
      current.profit += entry.grossProfit;
      map.set(entry.productId, current);
    }
    return Array.from(map.values())
      .sort((a, b) => b.profit - a.profit)
      .slice(0, 6);
  }, [salesLedger]);

  const inputQuantity = numberFromInput(quantity);
  const inputUnitCost = numberFromInput(unitCost);
  const countDelta = selectedProduct && Number.isFinite(inputQuantity) ? inputQuantity - selectedProduct.stock : 0;
  const operationNeedsReason = operation === "count" || operation === "write_off";
  const predictedWeightedCost = selectedProduct && Number.isFinite(inputQuantity) && Number.isFinite(inputUnitCost) && inputQuantity > 0
    ? ((selectedProduct.stock * selectedProduct.cost) + (inputQuantity * inputUnitCost)) / (selectedProduct.stock + inputQuantity)
    : selectedProduct?.cost ?? 0;

  const queueAndSyncMovement = async (movement: InventoryMovement, actionLabel: string) => {
    if (!isSupabaseConfigured || !movement.storeId || !isSupabaseUuid(movement.storeId)) {
      return t("stock.noteLocalOnly", { action: actionLabel });
    }

    try {
      await queueCatalogOperation({
        localId: `${movement.movementType === "receive" ? "receipt" : "movement"}:${movement.id}`,
        storeId: movement.storeId,
        operation: movement.movementType === "receive" ? "stock_receive" : "inventory_movement",
        payload: movement,
        createdAt: movement.createdAt,
        syncStatus: "queued"
      });

      if (!forceOffline && navigator.onLine) {
        const result = await syncQueuedCatalogOperations(movement.storeId);
        return result.failed || result.skippedReason || result.synced === 0
          ? t("stock.noteQueuedError", {
              action: actionLabel,
              message: result.lastError ?? t("owner.syncRetryLater")
            })
          : t("stock.noteSynced", { action: actionLabel });
      }
      return t("stock.noteQueued", { action: actionLabel });
    } catch (error) {
      const message = error instanceof Error ? error.message : t("owner.localQueueUnavailable");
      return t("stock.noteQueueFailed", { action: actionLabel, message });
    }
  };

  const submitOperation = async () => {
    if (submissionInFlightRef.current || isSubmitting) {
      return;
    }

    if (!selectedProduct) {
      setNote(t("stock.createProductFirst"));
      return;
    }

    let actionLabel = t("stock.actionUpdated");

    if (operation === "receive") {
      if (!Number.isFinite(inputQuantity) || inputQuantity <= 0 || !Number.isFinite(inputUnitCost) || inputUnitCost < 0) {
        setNote(t("stock.invalidReceive"));
        return;
      }
      actionLabel = t("stock.actionReceived", { name: selectedProduct.name, cost: formatMoney(predictedWeightedCost) });
    } else if (operation === "count") {
      if (!Number.isFinite(inputQuantity) || inputQuantity < 0) {
        setNote(t("stock.enterCounted"));
        return;
      }
      if (inputQuantity === selectedProduct.stock) {
        setNote(t("stock.countMatches", { name: selectedProduct.name }));
        return;
      }
      if (!reason.trim()) {
        setNote(t("stock.countNoteRequired"));
        return;
      }
      actionLabel = t("stock.actionCounted", { name: selectedProduct.name, delta: `${countDelta > 0 ? "+" : ""}${countDelta}` });
    } else {
      if (!Number.isFinite(inputQuantity) || inputQuantity <= 0) {
        setNote(t("stock.enterWriteOffQty"));
        return;
      }
      if (inputQuantity > selectedProduct.stock) {
        setNote(t("stock.onlyAvailable", { count: selectedProduct.stock }));
        return;
      }
      if (!reason.trim()) {
        setNote(t("stock.writeOffReasonRequired"));
        return;
      }
      actionLabel = t("stock.actionWriteOff", { name: selectedProduct.name });
    }

    submissionInFlightRef.current = true;
    setIsSubmitting(true);
    setNote(t("stock.recordingNote"));
    try {
      const movement =
        operation === "receive"
          ? receiveStock(
              selectedProduct.id,
              inputQuantity,
              inputUnitCost,
              reason.trim() || "Supplier delivery",
              reference.trim(),
              supplierId || undefined,
              selectedSupplier?.name
            )
          : operation === "count"
            ? countStock(selectedProduct.id, inputQuantity, reason.trim())
            : adjustStock(selectedProduct.id, -inputQuantity, reason.trim());

      if (!movement) {
        setNote(t("stock.updateFailed"));
        return;
      }

      setNote(await queueAndSyncMovement(movement, actionLabel));
      setQuantity("");
      setUnitCost("");
      setReference("");
      setReason("");
      setSupplierId("");
    } finally {
      submissionInFlightRef.current = false;
      setIsSubmitting(false);
    }
  };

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
        <div>
          <Boxes size={20} />
          <span>{t("owner.totalStockQuantity")}</span>
          <strong>{totals.totalStock.toLocaleString("en-US")}</strong>
        </div>
        <div>
          <Boxes size={20} />
          <span>{t("owner.inventoryCostValue")}</span>
          <strong title={t("stock.costValueTitle")}>{formatMoney(totals.inventoryCost)}</strong>
        </div>
        <div>
          <Boxes size={20} />
          <span>{t("owner.inventoryRetailValue")}</span>
          <strong title={t("stock.retailValueTitle")}>{formatMoney(totals.inventoryRetail)}</strong>
        </div>
        <div>
          <TrendingUp size={20} />
          <span>{t("owner.potentialGrossProfit")}</span>
          <strong title={t("stock.potentialTitle")}>{formatMoney(totals.potentialGrossProfit)}</strong>
        </div>
        <div>
          <TrendingUp size={20} />
          <span>{t("owner.stockMargin")}</span>
          <strong title={t("stock.marginTitle")}>{totals.stockMargin}%</strong>
        </div>
        <div>
          <Boxes size={20} />
          <span>{t("owner.lowStock")}</span>
          <strong>{totals.lowStock.length}</strong>
        </div>
        <div>
          <PackageMinus size={20} />
          <span>{t("sell.outOfStock")}</span>
          <strong>{totals.outOfStock.length}</strong>
        </div>
      </div>
      </section>

      <div className="inventory-grid inventory-operations-grid">
        <article className="inventory-panel inventory-operation-panel">
          <header>
            <PackagePlus size={20} />
            <strong>{t("stock.operations")}</strong>
          </header>

          <div className="inventory-operation-tabs" aria-label={t("stock.operationLabel")}>
            <button className={operation === "receive" ? "active" : ""} type="button" onClick={() => setOperation("receive")} disabled={isSubmitting}>
              <PackagePlus size={16} />
              {t("stock.receive")}
            </button>
            <button className={operation === "count" ? "active" : ""} type="button" onClick={() => setOperation("count")} disabled={isSubmitting}>
              <ClipboardCheck size={16} />
              {t("stock.count")}
            </button>
            <button className={operation === "write_off" ? "active" : ""} type="button" onClick={() => setOperation("write_off")} disabled={isSubmitting}>
              <PackageMinus size={16} />
              {t("stock.writeOff")}
            </button>
          </div>

          <label className="inventory-product-field">
            <span>{t("owner.product")}</span>
            <select value={selectedProduct?.id ?? ""} onChange={(event) => setSelectedProductId(event.target.value)} disabled={isSubmitting}>
              {products.map((product) => (
                <option key={product.id} value={product.id}>
                  {t("stock.productOption", { name: product.name, sku: product.sku, stock: product.stock })}
                </option>
              ))}
            </select>
          </label>

          {selectedProduct && (
            <div className="inventory-context">
              <div>
                <span>{t("stock.availableNow")}</span>
                <strong>{selectedProduct.stock}</strong>
              </div>
              <div>
                <span>{t("stock.currentCost")}</span>
                <strong>{formatMoney(selectedProduct.cost)}</strong>
              </div>
              <div>
                <span>{t("products.lowStockAlert")}</span>
                <strong>{selectedProduct.lowStockThreshold}</strong>
              </div>
            </div>
          )}

          <div className="inventory-operation-fields">
            <label>
              <span>{operation === "count" ? t("stock.qtyCounted") : operation === "write_off" ? t("stock.qtyRemove") : t("stock.qtyReceived")}</span>
              <input
                inputMode="decimal"
                type="number"
                min="0"
                step="any"
                value={quantity}
                onChange={(event) => setQuantity(event.target.value)}
                placeholder={operation === "count" ? t("stock.countOnShelf") : "0"}
                disabled={isSubmitting}
              />
            </label>
            {operation === "receive" && (
              <label>
                <span>{t("stock.unitCostPaid")}</span>
                <input
                  inputMode="decimal"
                  type="number"
                  min="0"
                  step="any"
                  value={unitCost}
                  onChange={(event) => setUnitCost(event.target.value)}
                  placeholder={t("stock.costPerUnit")}
                  disabled={isSubmitting}
                />
              </label>
            )}
            {operation === "receive" && (
              <label>
                <span>{t("stock.invoiceRef")}</span>
                <input value={reference} maxLength={120} onChange={(event) => setReference(event.target.value)} placeholder={t("stock.optionalReference")} disabled={isSubmitting} />
              </label>
            )}
            {operation === "receive" && (
              <label>
                <span>{t("owner.supplier")}</span>
                <select value={supplierId} onChange={(event) => setSupplierId(event.target.value)} disabled={isSubmitting || !suppliers.length}>
                  <option value="">{t("stock.noSupplier")}</option>
                  {suppliers.map((supplier) => (
                    <option key={supplier.id} value={supplier.id}>{supplier.name}</option>
                  ))}
                </select>
              </label>
            )}
            <label className={operation === "receive" ? "inventory-note-field" : ""}>
              <span>{operation === "write_off" ? t("stock.writeOffReason") : operation === "count" ? t("stock.countNote") : t("payout.note")}</span>
              <input
                value={reason}
                maxLength={500}
                onChange={(event) => setReason(event.target.value)}
                placeholder={operation === "write_off" ? t("stock.writeOffWhy") : operation === "count" ? t("stock.countWhy") : t("stock.optionalNote")}
                required={operationNeedsReason}
                aria-required={operationNeedsReason}
                disabled={isSubmitting}
              />
            </label>
          </div>

          {operation === "write_off" && (
            <div className="inventory-reason-presets" aria-label={t("stock.writeOffReason")}>
              {writeOffReasonOptions.map((preset) => (
                <button key={preset.value} type="button" className={reason === preset.value ? "active" : ""} onClick={() => setReason(preset.value)} disabled={isSubmitting}>
                  {t(preset.labelKey)}
                </button>
              ))}
            </div>
          )}

          {selectedProduct && operation === "receive" && Number.isFinite(inputQuantity) && inputQuantity > 0 && Number.isFinite(inputUnitCost) && inputUnitCost >= 0 && (
            <p className="inventory-operation-preview">
              {t("stock.receivePreview", {
                quantity: inputQuantity,
                cost: formatMoney(inputUnitCost),
                weighted: formatMoney(predictedWeightedCost)
              })}
            </p>
          )}
          {selectedProduct && operation === "count" && Number.isFinite(inputQuantity) && inputQuantity >= 0 && (
            <p className="inventory-operation-preview">
              {t("stock.countDifference", { delta: `${countDelta > 0 ? "+" : ""}${countDelta}` })}
            </p>
          )}

          <div className="inventory-actions">
            <button type="button" className="inventory-submit" onClick={() => void submitOperation()} disabled={!selectedProduct || isSubmitting}>
              {operation === "receive" ? <PackagePlus size={18} /> : operation === "count" ? <ClipboardCheck size={18} /> : <PackageMinus size={18} />}
              {isSubmitting ? t("stock.recording") : operation === "receive" ? t("stock.receiveStock") : operation === "count" ? t("stock.postCount") : t("stock.recordWriteOff")}
            </button>
          </div>
          {note && <p className="admin-provision-note">{note}</p>}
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

        <article className="inventory-panel">
          <header>
            <Boxes size={20} />
            <strong>{t("owner.lowStock")}</strong>
          </header>
          <div className="profit-list">
            {totals.lowStock.length ? (
              totals.lowStock.map((product) => (
                <div key={product.id}>
                  <span>{product.name}</span>
                  <strong>{product.stock}</strong>
                  <small>{t("owner.alertAt", { count: product.lowStockThreshold })}</small>
                </div>
              ))
            ) : (
              <p className="empty-note">{t("stock.noLowStock")}</p>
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
                    <span>{movement.sku}</span>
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
