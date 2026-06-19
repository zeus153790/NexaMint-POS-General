import { BarChart3, Boxes, PackagePlus, TrendingUp } from "lucide-react";
import { useMemo, useState } from "react";
import { saveInventoryMovementToSupabase } from "../services/catalogService";
import { usePOSStore } from "../stores/posStore";
import { formatMoney } from "../utils/currency";

export function InventoryDashboard() {
  const products = usePOSStore((state) => state.products);
  const inventoryMovements = usePOSStore((state) => state.inventoryMovements);
  const salesLedger = usePOSStore((state) => state.salesLedger);
  const adjustStock = usePOSStore((state) => state.adjustStock);
  const [selectedProductId, setSelectedProductId] = useState(products[0]?.id ?? "");
  const [quantity, setQuantity] = useState("");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const selectedProduct = products.find((product) => product.id === selectedProductId) ?? products[0];

  const totals = useMemo(() => {
    const revenue = salesLedger.reduce((sum, entry) => sum + entry.revenue, 0);
    const cost = salesLedger.reduce((sum, entry) => sum + entry.cost, 0);
    const grossProfit = revenue - cost;
    const inventoryCost = products.reduce((sum, product) => sum + product.stock * product.cost, 0);
    const inventoryRetail = products.reduce((sum, product) => sum + product.stock * product.price, 0);
    const lowStock = products.filter((product) => product.stock <= product.lowStockThreshold);
    return {
      revenue,
      cost,
      grossProfit,
      grossMargin: revenue > 0 ? Math.round((grossProfit / revenue) * 100) : 0,
      inventoryCost,
      inventoryRetail,
      lowStock
    };
  }, [products, salesLedger]);

  const profitByProduct = useMemo(() => {
    const map = new Map<string, { name: string; quantity: number; revenue: number; cost: number; profit: number }>();
    for (const entry of salesLedger) {
      const current = map.get(entry.productId) ?? {
        name: entry.productName,
        quantity: 0,
        revenue: 0,
        cost: 0,
        profit: 0
      };
      current.quantity += entry.quantity;
      current.revenue += entry.revenue;
      current.cost += entry.cost;
      current.profit += entry.grossProfit;
      map.set(entry.productId, current);
    }
    return Array.from(map.values())
      .sort((a, b) => b.profit - a.profit)
      .slice(0, 6);
  }, [salesLedger]);

  const submitMovement = async (direction: 1 | -1) => {
    const amount = Math.abs(Number(quantity));
    if (!selectedProduct || !amount || Number.isNaN(amount)) {
      setNote("Choose a product and enter a stock quantity.");
      return;
    }

    const signedAmount = direction * amount;
    const movement = adjustStock(
      selectedProduct.id,
      signedAmount,
      reason || (direction > 0 ? "Stock received" : "Stock adjustment")
    );
    if (!movement) {
      setNote("Stock update failed.");
      return;
    }

    const syncResult = await saveInventoryMovementToSupabase(movement);
    setNote(
      syncResult.error
        ? `${selectedProduct.name} stock updated offline. Supabase sync failed: ${syncResult.error}`
        : `${selectedProduct.name} stock updated${syncResult.skippedReason ? " offline" : " and synced"}.`
    );
    setQuantity("");
    setReason("");
  };

  return (
    <section className="inventory-shell">
      <div className="manager-summary">
        <div>
          <BarChart3 size={20} />
          <span>Revenue</span>
          <strong>{formatMoney(totals.revenue)}</strong>
        </div>
        <div>
          <TrendingUp size={20} />
          <span>Gross profit</span>
          <strong>{formatMoney(totals.grossProfit)}</strong>
        </div>
        <div>
          <TrendingUp size={20} />
          <span>Margin</span>
          <strong>{totals.grossMargin}%</strong>
        </div>
        <div>
          <Boxes size={20} />
          <span>Inventory cost</span>
          <strong>{formatMoney(totals.inventoryCost)}</strong>
        </div>
        <div>
          <Boxes size={20} />
          <span>Retail value</span>
          <strong>{formatMoney(totals.inventoryRetail)}</strong>
        </div>
        <div>
          <Boxes size={20} />
          <span>Low stock</span>
          <strong>{totals.lowStock.length}</strong>
        </div>
      </div>

      <div className="inventory-grid">
        <article className="inventory-panel">
          <header>
            <PackagePlus size={20} />
            <strong>Stock adjustment</strong>
          </header>
          <select value={selectedProduct?.id ?? ""} onChange={(event) => setSelectedProductId(event.target.value)}>
            {products.map((product) => (
              <option key={product.id} value={product.id}>
                {product.name} · {product.sku} · stock {product.stock}
              </option>
            ))}
          </select>
          <input
            inputMode="numeric"
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
            placeholder="Quantity"
          />
          <input value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Reason / note" />
          <div className="inventory-actions">
            <button type="button" onClick={() => void submitMovement(1)}>
              Receive stock
            </button>
            <button type="button" onClick={() => void submitMovement(-1)}>
              Adjust out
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
                  <small>
                    {item.quantity} sold · {formatMoney(item.revenue)} sales
                  </small>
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
              <th>After</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            {inventoryMovements.slice(0, 25).map((movement) => (
              <tr key={movement.id}>
                <td>{new Date(movement.createdAt).toLocaleString()}</td>
                <td>
                  <strong>{movement.productName}</strong>
                  <span>{movement.sku}</span>
                </td>
                <td>{movement.movementType}</td>
                <td className={movement.quantityChange < 0 ? "table-low" : ""}>{movement.quantityChange}</td>
                <td>{movement.quantityAfter}</td>
                <td>{movement.reason ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
