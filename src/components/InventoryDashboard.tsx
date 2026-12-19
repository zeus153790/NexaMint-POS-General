import { Boxes, ClipboardCheck, PackageMinus, PackagePlus, TrendingUp } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { isSupabaseUuid } from "../services/catalogService";
import { listStoreSuppliers } from "../services/myanmarRetailService";
import { queueCatalogOperation } from "../services/offlineQueue";
import { isSupabaseConfigured } from "../services/supabase";
import { syncQueuedCatalogOperations } from "../services/syncService";
import { usePOSStore } from "../stores/posStore";
import type { InventoryMovement, Supplier } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

type InventoryOperation = "receive" | "count" | "write_off";

const writeOffReasons = ["Damaged", "Expired", "Lost", "Personal use", "Other"];

function numberFromInput(value: string) {
  if (!value.trim()) {
    return Number.NaN;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function InventoryDashboard() {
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
    let syncNote = `${actionLabel} locally.`;
    if (!isSupabaseConfigured || !movement.storeId || !isSupabaseUuid(movement.storeId)) {
      return `${syncNote} This shop is currently running in local mode.`;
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
        syncNote = result.failed || result.skippedReason || result.synced === 0
          ? `${actionLabel} locally and queued for Supabase. ${result.lastError ?? "Sync will retry later."}`
          : `${actionLabel} and synced.`;
      } else {
        syncNote = `${actionLabel} locally and queued for Supabase.`;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Local queue unavailable.";
      syncNote = `${actionLabel} locally. Could not queue the Supabase sync: ${message}`;
    }
    return syncNote;
  };

  const submitOperation = async () => {
    if (submissionInFlightRef.current || isSubmitting) {
      return;
    }

    if (!selectedProduct) {
      setNote("Create a product before recording inventory activity.");
      return;
    }

    let actionLabel = "Stock updated";

    if (operation === "receive") {
      if (!Number.isFinite(inputQuantity) || inputQuantity <= 0 || !Number.isFinite(inputUnitCost) || inputUnitCost < 0) {
        setNote("Enter a positive received quantity and a valid unit cost.");
        return;
      }
      actionLabel = `${selectedProduct.name} received. Estimated weighted cost ${formatMoney(predictedWeightedCost)}.`;
    } else if (operation === "count") {
      if (!Number.isFinite(inputQuantity) || inputQuantity < 0) {
        setNote("Enter the actual quantity counted on the shelf.");
        return;
      }
      if (inputQuantity === selectedProduct.stock) {
        setNote(`${selectedProduct.name} already matches the counted quantity. No stock movement was recorded.`);
        return;
      }
      if (!reason.trim()) {
        setNote("Add a count note before posting a stock difference.");
        return;
      }
      actionLabel = `${selectedProduct.name} count posted (${countDelta > 0 ? "+" : ""}${countDelta} units).`;
    } else {
      if (!Number.isFinite(inputQuantity) || inputQuantity <= 0) {
        setNote("Enter the quantity to write off.");
        return;
      }
      if (inputQuantity > selectedProduct.stock) {
        setNote(`Only ${selectedProduct.stock} units are available at this branch.`);
        return;
      }
      if (!reason.trim()) {
        setNote("Choose or enter a reason before recording a write-off.");
        return;
      }
      actionLabel = `${selectedProduct.name} write-off recorded.`;
    }

    submissionInFlightRef.current = true;
    setIsSubmitting(true);
    setNote("Recording stock activity...");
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
        setNote("Stock update failed. Refresh the shop catalog and try again.");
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
            <span>Inventory health</span>
            <h2 id="inventory-valuation-title">Current stock valuation</h2>
          </div>
          <p>Potential values use current cost and selling price. They are not completed-sale profit.</p>
        </header>
      <div className="inventory-valuation-grid">
        <div>
          <Boxes size={20} />
          <span>Total stock quantity</span>
          <strong>{totals.totalStock.toLocaleString("en-US")}</strong>
        </div>
        <div>
          <Boxes size={20} />
          <span>Inventory cost value</span>
          <strong title="Current available quantity multiplied by current unit cost">{formatMoney(totals.inventoryCost)}</strong>
        </div>
        <div>
          <Boxes size={20} />
          <span>Inventory retail value</span>
          <strong title="Current available quantity multiplied by current selling price">{formatMoney(totals.inventoryRetail)}</strong>
        </div>
        <div>
          <TrendingUp size={20} />
          <span>Potential gross profit</span>
          <strong title="Inventory retail value minus inventory cost value">{formatMoney(totals.potentialGrossProfit)}</strong>
        </div>
        <div>
          <TrendingUp size={20} />
          <span>Stock margin</span>
          <strong title="Potential gross profit divided by inventory retail value">{totals.stockMargin}%</strong>
        </div>
        <div>
          <Boxes size={20} />
          <span>Low stock</span>
          <strong>{totals.lowStock.length}</strong>
        </div>
        <div>
          <PackageMinus size={20} />
          <span>Out of stock</span>
          <strong>{totals.outOfStock.length}</strong>
        </div>
      </div>
      </section>

      <div className="inventory-grid inventory-operations-grid">
        <article className="inventory-panel inventory-operation-panel">
          <header>
            <PackagePlus size={20} />
            <strong>Inventory operations</strong>
          </header>

          <div className="inventory-operation-tabs" aria-label="Inventory operation">
            <button className={operation === "receive" ? "active" : ""} type="button" onClick={() => setOperation("receive")} disabled={isSubmitting}>
              <PackagePlus size={16} />
              Receive
            </button>
            <button className={operation === "count" ? "active" : ""} type="button" onClick={() => setOperation("count")} disabled={isSubmitting}>
              <ClipboardCheck size={16} />
              Stock count
            </button>
            <button className={operation === "write_off" ? "active" : ""} type="button" onClick={() => setOperation("write_off")} disabled={isSubmitting}>
              <PackageMinus size={16} />
              Write-off
            </button>
          </div>

          <label className="inventory-product-field">
            <span>Product</span>
            <select value={selectedProduct?.id ?? ""} onChange={(event) => setSelectedProductId(event.target.value)} disabled={isSubmitting}>
              {products.map((product) => (
                <option key={product.id} value={product.id}>
                  {product.name} · {product.sku} · stock {product.stock}
                </option>
              ))}
            </select>
          </label>

          {selectedProduct && (
            <div className="inventory-context">
              <div>
                <span>Available now</span>
                <strong>{selectedProduct.stock}</strong>
              </div>
              <div>
                <span>Current cost</span>
                <strong>{formatMoney(selectedProduct.cost)}</strong>
              </div>
              <div>
                <span>Low-stock alert</span>
                <strong>{selectedProduct.lowStockThreshold}</strong>
              </div>
            </div>
          )}

          <div className="inventory-operation-fields">
            <label>
              <span>{operation === "count" ? "Actual quantity counted" : operation === "write_off" ? "Quantity to remove" : "Quantity received"}</span>
              <input
                inputMode="decimal"
                type="number"
                min="0"
                step="any"
                value={quantity}
                onChange={(event) => setQuantity(event.target.value)}
                placeholder={operation === "count" ? "Count on shelf" : "0"}
                disabled={isSubmitting}
              />
            </label>
            {operation === "receive" && (
              <label>
                <span>Unit cost paid</span>
                <input
                  inputMode="decimal"
                  type="number"
                  min="0"
                  step="any"
                  value={unitCost}
                  onChange={(event) => setUnitCost(event.target.value)}
                  placeholder="Cost per unit"
                  disabled={isSubmitting}
                />
              </label>
            )}
            {operation === "receive" && (
              <label>
                <span>Invoice / delivery ref</span>
                <input value={reference} maxLength={120} onChange={(event) => setReference(event.target.value)} placeholder="Optional reference" disabled={isSubmitting} />
              </label>
            )}
            {operation === "receive" && (
              <label>
                <span>Supplier</span>
                <select value={supplierId} onChange={(event) => setSupplierId(event.target.value)} disabled={isSubmitting || !suppliers.length}>
                  <option value="">No supplier selected</option>
                  {suppliers.map((supplier) => (
                    <option key={supplier.id} value={supplier.id}>{supplier.name}</option>
                  ))}
                </select>
              </label>
            )}
            <label className={operation === "receive" ? "inventory-note-field" : ""}>
              <span>{operation === "write_off" ? "Write-off reason" : operation === "count" ? "Count note" : "Note"}</span>
              <input
                value={reason}
                maxLength={500}
                onChange={(event) => setReason(event.target.value)}
                placeholder={operation === "write_off" ? "Why is stock leaving?" : operation === "count" ? "Why does the count differ?" : "Optional note"}
                required={operationNeedsReason}
                aria-required={operationNeedsReason}
                disabled={isSubmitting}
              />
            </label>
          </div>

          {operation === "write_off" && (
            <div className="inventory-reason-presets" aria-label="Write-off reason">
              {writeOffReasons.map((preset) => (
                <button key={preset} type="button" className={reason === preset ? "active" : ""} onClick={() => setReason(preset)} disabled={isSubmitting}>
                  {preset}
                </button>
              ))}
            </div>
          )}

          {selectedProduct && operation === "receive" && Number.isFinite(inputQuantity) && inputQuantity > 0 && Number.isFinite(inputUnitCost) && inputUnitCost >= 0 && (
            <p className="inventory-operation-preview">
              {inputQuantity} received at {formatMoney(inputUnitCost)}. Estimated weighted cost: <strong>{formatMoney(predictedWeightedCost)}</strong>. The final cost refreshes after Supabase syncs.
            </p>
          )}
          {selectedProduct && operation === "count" && Number.isFinite(inputQuantity) && inputQuantity >= 0 && (
            <p className="inventory-operation-preview">
              Count difference: <strong>{countDelta > 0 ? "+" : ""}{countDelta}</strong> units.
            </p>
          )}

          <div className="inventory-actions">
            <button type="button" className="inventory-submit" onClick={() => void submitOperation()} disabled={!selectedProduct || isSubmitting}>
              {operation === "receive" ? <PackagePlus size={18} /> : operation === "count" ? <ClipboardCheck size={18} /> : <PackageMinus size={18} />}
              {isSubmitting ? "Recording..." : operation === "receive" ? "Receive stock" : operation === "count" ? "Post stock count" : "Record write-off"}
            </button>
          </div>
          {note && <p className="admin-provision-note">{note}</p>}
        </article>

        <article className="inventory-panel">
          <header>
            <TrendingUp size={20} />
            <strong>Top gross profit</strong>
          </header>
          <div className="profit-list">
            {profitByProduct.length ? (
              profitByProduct.map((item) => (
                <div key={item.name}>
                  <span>{item.name}</span>
                  <strong>{formatMoney(item.profit)}</strong>
                  <small>{item.quantity} sold · {formatMoney(item.revenue)} sales</small>
                </div>
              ))
            ) : (
              <p className="empty-note">No completed sales yet.</p>
            )}
          </div>
        </article>

        <article className="inventory-panel">
          <header>
            <Boxes size={20} />
            <strong>Low stock</strong>
          </header>
          <div className="profit-list">
            {totals.lowStock.length ? (
              totals.lowStock.map((product) => (
                <div key={product.id}>
                  <span>{product.name}</span>
                  <strong>{product.stock}</strong>
                  <small>Alert at {product.lowStockThreshold}</small>
                </div>
              ))
            ) : (
              <p className="empty-note">No low-stock products.</p>
            )}
          </div>
        </article>
      </div>

      <div className="product-table">
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Product</th>
              <th>Type</th>
              <th>Qty</th>
              <th>Receipt cost</th>
              <th>After</th>
              <th>Reason</th>
              <th>Reference</th>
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
                  <td>{movement.movementType}</td>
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
                <td colSpan={8} className="empty-note">Stock activity will appear here after receiving, counting, or selling an item.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
