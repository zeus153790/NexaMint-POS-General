import {
  BarChart3,
  Boxes,
  CalendarDays,
  CircleAlert,
  CircleDollarSign,
  CloudOff,
  Download,
  Filter,
  PackageSearch,
  ReceiptText,
  Search,
  TrendingUp
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import { getQueuedCatalogOperations, getQueuedTransactions } from "../services/offlineQueue";
import { usePOSStore } from "../stores/posStore";
import { formatDateTime, formatMoney } from "../utils/currency";

type ReportRange = "daily" | "monthly" | "yearly" | "custom";

function percent(value: number) {
  if (!Number.isFinite(value)) {
    return "0%";
  }
  return `${Math.round(value)}%`;
}

function dateInputValue(date: Date) {
  // Date inputs represent a shop's local business day, not a UTC day. Using
  // toISOString() moves early-morning Myanmar sales into the prior date.
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function reportBounds(range: ReportRange, customFrom: string, customTo: string) {
  const now = new Date();
  const start = new Date(now);
  const end = new Date(now);

  if (range === "daily") {
    start.setHours(0, 0, 0, 0);
    end.setHours(24, 0, 0, 0);
  } else if (range === "monthly") {
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
    end.setMonth(start.getMonth() + 1, 1);
    end.setHours(0, 0, 0, 0);
  } else if (range === "yearly") {
    start.setMonth(0, 1);
    start.setHours(0, 0, 0, 0);
    end.setFullYear(start.getFullYear() + 1, 0, 1);
    end.setHours(0, 0, 0, 0);
  } else {
    const customStart = customFrom ? new Date(`${customFrom}T00:00:00`) : new Date(0);
    const customEnd = customTo ? new Date(`${customTo}T00:00:00`) : now;
    customEnd.setDate(customEnd.getDate() + 1);
    return { start: customStart, end: customEnd };
  }

  return { start, end };
}

function csvCell(value: string | number) {
  // Spreadsheet programs evaluate formula-looking text on open. Product names
  // and notes are user supplied, so keep those values as literal text.
  const text = typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value);
  if (/[",\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function ReportsDashboard() {
  const products = usePOSStore((state) => state.products);
  const counters = usePOSStore((state) => state.counters);
  const salesLedger = usePOSStore((state) => state.salesLedger);
  const inventoryMovements = usePOSStore((state) => state.inventoryMovements);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const clients = usePOSStore((state) => state.clients);
  const [range, setRange] = useState<ReportRange>("daily");
  const [customFrom, setCustomFrom] = useState(dateInputValue(new Date()));
  const [customTo, setCustomTo] = useState(dateInputValue(new Date()));
  const [counterFilter, setCounterFilter] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [transactionQuery, setTransactionQuery] = useState("");
  const [selectedTransactionKey, setSelectedTransactionKey] = useState("");
  const [offlineAttention, setOfflineAttention] = useState({ sales: 0, catalog: 0, failed: 0 });
  const activeStoreId = clients.find((client) => client.id === activeClientId)?.storeId ?? activeClientId;

  const refreshOfflineAttention = useCallback(async () => {
    try {
      const [transactions, catalogOperations] = await Promise.all([
        getQueuedTransactions(activeStoreId),
        getQueuedCatalogOperations(activeStoreId)
      ]);
      setOfflineAttention({
        sales: transactions.filter((transaction) => transaction.syncStatus !== "synced").length,
        catalog: catalogOperations.length,
        failed: transactions.filter((transaction) => transaction.syncStatus === "failed").length + catalogOperations.filter((operation) => operation.syncStatus === "failed").length
      });
    } catch {
      setOfflineAttention({ sales: 0, catalog: 0, failed: 0 });
    }
  }, [activeStoreId]);

  useEffect(() => {
    void refreshOfflineAttention();
    window.addEventListener("focus", refreshOfflineAttention);
    window.addEventListener("nexamint:offline-queue-changed", refreshOfflineAttention);
    return () => {
      window.removeEventListener("focus", refreshOfflineAttention);
      window.removeEventListener("nexamint:offline-queue-changed", refreshOfflineAttention);
    };
  }, [refreshOfflineAttention]);

  const productMeta = useMemo(
    () => new Map(products.map((product) => [product.id, { category: product.category, counterId: product.counterId }])),
    [products]
  );

  const categories = useMemo(
    () => Array.from(new Set(products.map((product) => product.category || "General"))).sort(),
    [products]
  );

  const entriesForRange = (selectedRange: ReportRange) => {
    const { start, end } = reportBounds(selectedRange, customFrom, customTo);
    return salesLedger.filter((entry) => {
      const createdAt = new Date(entry.createdAt);
      const category = productMeta.get(entry.productId)?.category ?? "Manual";
      const matchesDate = createdAt >= start && createdAt < end;
      const matchesCounter = counterFilter === "all" || entry.counterId === counterFilter;
      const matchesCategory = categoryFilter === "all" || category === categoryFilter;
      return matchesDate && matchesCounter && matchesCategory;
    });
  };

  const filteredLedger = useMemo(
    () => entriesForRange(range),
    [categoryFilter, counterFilter, customFrom, customTo, productMeta, range, salesLedger]
  );

  const report = useMemo(() => {
    const revenue = filteredLedger.reduce((sum, entry) => sum + entry.revenue, 0);
    const cost = filteredLedger.reduce((sum, entry) => sum + entry.cost, 0);
    const grossProfit = revenue - cost;
    const quantitySold = filteredLedger.reduce((sum, entry) => sum + entry.quantity, 0);
    const saleCount = new Set(
      filteredLedger.map((entry) => entry.transactionId ?? `${entry.createdAt}:${entry.id}`)
    ).size;
    const inventoryCost = products.reduce((sum, product) => sum + product.stock * product.cost, 0);
    const inventoryRetail = products.reduce((sum, product) => sum + product.stock * product.price, 0);
    const lowStock = products.filter((product) => product.stock <= product.lowStockThreshold);
    const margin = revenue > 0 ? (grossProfit / revenue) * 100 : 0;

    const counterNames = new Map(counters.map((counter) => [counter.id, counter.name]));
    const byProduct = new Map<string, {
      name: string;
      counter: string;
      quantity: number;
      revenue: number;
      cost: number;
      profit: number;
      category: string;
    }>();
    const byCounter = new Map<string, { name: string; revenue: number; profit: number }>();

    for (const entry of filteredLedger) {
      const category = productMeta.get(entry.productId)?.category ?? "Manual";
      const productCurrent = byProduct.get(entry.productId) ?? {
        name: entry.productName,
        counter: counterNames.get(entry.counterId) ?? "General",
        quantity: 0,
        revenue: 0,
        cost: 0,
        profit: 0,
        category
      };
      productCurrent.quantity += entry.quantity;
      productCurrent.revenue += entry.revenue;
      productCurrent.cost += entry.cost;
      productCurrent.profit += entry.grossProfit;
      byProduct.set(entry.productId, productCurrent);

      const counterCurrent = byCounter.get(entry.counterId) ?? {
        name: counterNames.get(entry.counterId) ?? "General",
        revenue: 0,
        profit: 0
      };
      counterCurrent.revenue += entry.revenue;
      counterCurrent.profit += entry.grossProfit;
      byCounter.set(entry.counterId, counterCurrent);
    }

    return {
      revenue,
      cost,
      grossProfit,
      quantitySold,
      saleCount,
      inventoryCost,
      inventoryRetail,
      lowStock,
      margin,
      topProducts: Array.from(byProduct.values()).sort((a, b) => b.profit - a.profit).slice(0, 6),
      counterBreakdown: Array.from(byCounter.values()).sort((a, b) => b.revenue - a.revenue).slice(0, 5)
    };
  }, [counters, filteredLedger, productMeta, products]);

  const transactions = useMemo(() => {
    const counterNames = new Map(counters.map((counter) => [counter.id, counter.name]));
    const grouped = new Map<
      string,
      {
        key: string;
        orderId: string;
        createdAt: string;
        items: typeof filteredLedger;
        quantity: number;
        revenue: number;
        cost: number;
        grossProfit: number;
        counters: Set<string>;
        categories: Set<string>;
      }
    >();

    for (const entry of filteredLedger) {
      const transactionKey = entry.transactionId ?? `${entry.createdAt}:${entry.id}`;
      const current = grouped.get(transactionKey) ?? {
        key: transactionKey,
        orderId: entry.transactionId
          ? `#NX-${entry.transactionId.replace(/[^a-z0-9]/gi, "").slice(-8).toUpperCase()}`
          : `#NX-${new Date(entry.createdAt).getTime().toString().slice(-7)}`,
        createdAt: entry.createdAt,
        items: [],
        quantity: 0,
        revenue: 0,
        cost: 0,
        grossProfit: 0,
        counters: new Set<string>(),
        categories: new Set<string>()
      };

      current.items.push(entry);
      current.quantity += entry.quantity;
      current.revenue += entry.revenue;
      current.cost += entry.cost;
      current.grossProfit += entry.grossProfit;
      current.counters.add(counterNames.get(entry.counterId) ?? "General");
      current.categories.add(productMeta.get(entry.productId)?.category ?? "Manual");
      grouped.set(transactionKey, current);
    }

    return Array.from(grouped.values()).sort(
      (first, second) => new Date(second.createdAt).getTime() - new Date(first.createdAt).getTime()
    );
  }, [counters, filteredLedger, productMeta]);

  const filteredTransactions = useMemo(() => {
    const normalized = transactionQuery.trim().toLowerCase();
    if (!normalized) {
      return transactions;
    }

    return transactions.filter((transaction) => {
      const itemText = transaction.items
        .map((item) => `${item.productName} ${item.sku}`)
        .join(" ")
        .toLowerCase();
      return (
        transaction.orderId.toLowerCase().includes(normalized) ||
        itemText.includes(normalized) ||
        Array.from(transaction.counters).join(" ").toLowerCase().includes(normalized) ||
        Array.from(transaction.categories).join(" ").toLowerCase().includes(normalized)
      );
    });
  }, [transactionQuery, transactions]);

  const selectedTransaction =
    filteredTransactions.find((transaction) => transaction.key === selectedTransactionKey) ?? filteredTransactions[0];

  const costRatio = report.revenue > 0 ? (report.cost / report.revenue) * 100 : 0;
  const profitRatio = report.revenue > 0 ? (report.grossProfit / report.revenue) * 100 : 0;
  const averageSale = report.saleCount > 0 ? report.revenue / report.saleCount : 0;
  const rangeLabels: Record<ReportRange, string> = {
    daily: "Daily",
    monthly: "Monthly",
    yearly: "Yearly",
    custom: "Custom"
  };

  const downloadCsv = (downloadRange: ReportRange = range) => {
    const entries = entriesForRange(downloadRange);
    const revenue = entries.reduce((sum, entry) => sum + entry.revenue, 0);
    const cost = entries.reduce((sum, entry) => sum + entry.cost, 0);
    const counterLabel = counters.find((counter) => counter.id === counterFilter)?.name ?? "All counters";
    const summaryRows = [
      ["NexaMint POS Report", rangeLabels[downloadRange]],
      ["Counter", counterLabel],
      ["Category", categoryFilter === "all" ? "All categories" : categoryFilter],
      ["Revenue", revenue],
      ["Cost", cost],
      ["Gross Profit", revenue - cost],
      []
    ];
    const detailRows = entries.map((entry) => {
      const counterName = counters.find((counter) => counter.id === entry.counterId)?.name ?? "General";
      const category = productMeta.get(entry.productId)?.category ?? "Manual";
      return [
        formatDateTime(entry.createdAt),
        entry.productName,
        entry.sku,
        counterName,
        category,
        entry.quantity,
        entry.revenue,
        entry.cost,
        entry.grossProfit
      ];
    });
    const csv = [
      ...summaryRows,
      ["Time", "Product", "SKU", "Counter", "Category", "Qty", "Revenue", "Cost", "Gross Profit"],
      ...detailRows
    ]
      .map((row) => row.map((cell) => csvCell(cell)).join(","))
      .join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `nexamint-pos-${downloadRange}-report-${dateInputValue(new Date())}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="reports-shell">
      <div className="report-toolbar">
        <div className="report-segment" aria-label="Report date range">
          {(["daily", "monthly", "yearly", "custom"] as ReportRange[]).map((item) => (
            <button key={item} className={range === item ? "active" : ""} type="button" onClick={() => setRange(item)}>
              <CalendarDays size={16} />
              {rangeLabels[item]}
            </button>
          ))}
        </div>

        <label>
          <Filter size={16} />
          <select value={counterFilter} onChange={(event) => setCounterFilter(event.target.value)}>
            <option value="all">All counters</option>
            {counters.map((counter) => (
              <option key={counter.id} value={counter.id}>
                {counter.name}
              </option>
            ))}
          </select>
        </label>

        <label>
          <Filter size={16} />
          <select value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)}>
            <option value="all">All categories</option>
            {categories.map((category) => (
              <option key={category} value={category}>
                {category}
              </option>
            ))}
          </select>
        </label>

        {range === "custom" && (
          <>
            <input type="date" value={customFrom} onChange={(event) => setCustomFrom(event.target.value)} />
            <input type="date" value={customTo} onChange={(event) => setCustomTo(event.target.value)} />
          </>
        )}

        <button className="report-download" type="button" onClick={() => downloadCsv(range)}>
          <Download size={17} />
          Download CSV
        </button>

        <div className="quick-downloads">
          <button type="button" onClick={() => downloadCsv("daily")}>Daily</button>
          <button type="button" onClick={() => downloadCsv("monthly")}>Monthly</button>
          <button type="button" onClick={() => downloadCsv("yearly")}>Yearly</button>
          <button type="button" onClick={() => downloadCsv("custom")}>Custom</button>
        </div>
      </div>

      <div className="reports-grid">
        <article className="report-card">
          <CircleDollarSign size={20} />
          <span>Revenue</span>
          <strong>{formatMoney(report.revenue)}</strong>
          <small>{report.saleCount} sales</small>
        </article>
        <article className="report-card warning">
          <Boxes size={20} />
          <span>Total cost</span>
          <strong>{formatMoney(report.cost)}</strong>
          <small>{percent(costRatio)} of revenue</small>
        </article>
        <article className="report-card success">
          <TrendingUp size={20} />
          <span>Gross profit</span>
          <strong>{formatMoney(report.grossProfit)}</strong>
          <small>{percent(report.margin)} margin</small>
        </article>
        <article className="report-card">
          <ReceiptText size={20} />
          <span>Average sale</span>
          <strong>{formatMoney(averageSale)}</strong>
          <small>{report.quantitySold} units sold</small>
        </article>
      </div>

      <article className="owner-action-center">
        <header>
          <CircleAlert size={20} />
          <div>
            <strong>Owner action center</strong>
            <span>Only items that need attention are shown here.</span>
          </div>
        </header>
        <div className="owner-action-list">
          {report.lowStock.length > 0 && (
            <div className="owner-action warning">
              <Boxes size={18} />
              <span><strong>{report.lowStock.length} low-stock item{report.lowStock.length === 1 ? "" : "s"}</strong> need a receiving plan.</span>
            </div>
          )}
          {(offlineAttention.sales > 0 || offlineAttention.catalog > 0) && (
            <div className={`owner-action ${offlineAttention.failed > 0 ? "danger" : "info"}`}>
              <CloudOff size={18} />
              <span>
                <strong>{offlineAttention.failed > 0 ? `${offlineAttention.failed} sync issue${offlineAttention.failed === 1 ? "" : "s"}` : "Offline work waiting to sync"}</strong>
                {offlineAttention.sales > 0 ? ` · ${offlineAttention.sales} sale${offlineAttention.sales === 1 ? "" : "s"}` : ""}
                {offlineAttention.catalog > 0 ? ` · ${offlineAttention.catalog} catalog change${offlineAttention.catalog === 1 ? "" : "s"}` : ""}
              </span>
            </div>
          )}
          {report.lowStock.length === 0 && offlineAttention.sales === 0 && offlineAttention.catalog === 0 && (
            <div className="owner-action success">
              <TrendingUp size={18} />
              <span><strong>Today is clear.</strong> Stock alerts and local sync queues do not need action.</span>
            </div>
          )}
        </div>
      </article>

      <div className="reports-layout">
        <article className="report-panel report-wide">
          <header>
            <BarChart3 size={20} />
            <strong>Profit breakdown</strong>
          </header>
          <div className="breakdown-list">
            <div>
              <span>Revenue</span>
              <strong>{formatMoney(report.revenue)}</strong>
              <i style={{ "--bar-width": "100%" } as CSSProperties} />
            </div>
            <div className="cost">
              <span>Cost of goods</span>
              <strong>-{formatMoney(report.cost)}</strong>
              <i style={{ "--bar-width": `${Math.min(100, costRatio)}%` } as CSSProperties} />
            </div>
            <div className="profit">
              <span>Gross profit</span>
              <strong>{formatMoney(report.grossProfit)}</strong>
              <i style={{ "--bar-width": `${Math.min(100, profitRatio)}%` } as CSSProperties} />
            </div>
          </div>
        </article>

        <article className="report-panel report-wide transaction-history">
          <header>
            <ReceiptText size={20} />
            <strong>Transaction history</strong>
            <span>{filteredTransactions.length} sales</span>
          </header>

          <div className="transaction-workspace">
            <section className="transaction-list-panel">
              <div className="transaction-toolbar">
                <label className="transaction-search">
                  <Search size={17} />
                  <input
                    value={transactionQuery}
                    onChange={(event) => setTransactionQuery(event.target.value)}
                    placeholder="Search receipt, product, SKU"
                  />
                </label>
                <button type="button" onClick={() => downloadCsv(range)}>
                  <Download size={17} />
                  Export
                </button>
              </div>

              <div className="transaction-table-wrap">
                <table className="transaction-table">
                  <thead>
                    <tr>
                      <th>Receipt</th>
                      <th>Time</th>
                      <th>Items</th>
                      <th>Profit</th>
                      <th>Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredTransactions.map((transaction) => (
                      <tr
                        key={transaction.key}
                        className={selectedTransaction?.key === transaction.key ? "active" : ""}
                        onClick={() => setSelectedTransactionKey(transaction.key)}
                      >
                        <td>
                          <strong>{transaction.orderId}</strong>
                          <span className="status-chip">Completed</span>
                        </td>
                        <td>{formatDateTime(transaction.createdAt)}</td>
                        <td>{transaction.quantity}</td>
                        <td>{formatMoney(transaction.grossProfit)}</td>
                        <td>{formatMoney(transaction.revenue)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!filteredTransactions.length && <p className="empty-note">No transactions match this report filter.</p>}
              </div>
            </section>

            <aside className="transaction-detail">
              {selectedTransaction ? (
                <>
                  <div className="receipt-head">
                    <span>Receipt</span>
                    <strong>{selectedTransaction.orderId}</strong>
                    <small>{formatDateTime(selectedTransaction.createdAt)}</small>
                  </div>
                  <div className="receipt-lines">
                    {selectedTransaction.items.map((item) => (
                      <div key={item.id}>
                        <span>
                          <strong>{item.productName}</strong>
                          <small>{item.sku} · {item.quantity} sold</small>
                        </span>
                        <strong>{formatMoney(item.revenue)}</strong>
                      </div>
                    ))}
                  </div>
                  <div className="receipt-summary">
                    <div>
                      <span>Total cost</span>
                      <strong>{formatMoney(selectedTransaction.cost)}</strong>
                    </div>
                    <div>
                      <span>Gross profit</span>
                      <strong>{formatMoney(selectedTransaction.grossProfit)}</strong>
                    </div>
                    <div>
                      <span>Total sale</span>
                      <strong>{formatMoney(selectedTransaction.revenue)}</strong>
                    </div>
                  </div>
                </>
              ) : (
                <p className="empty-note">Complete a sale to review receipt details here.</p>
              )}
            </aside>
          </div>
        </article>

        <article className="report-panel">
          <header>
            <PackageSearch size={20} />
            <strong>Top products</strong>
          </header>
          <div className="report-list">
            {report.topProducts.length ? (
              report.topProducts.map((item) => (
                <div key={`${item.name}-${item.counter}`}>
                  <span>{item.name}</span>
                  <strong>{formatMoney(item.profit)}</strong>
                  <small>
                    {item.quantity} sold · {item.counter} · {item.category} · {formatMoney(item.revenue)}
                  </small>
                </div>
              ))
            ) : (
              <p className="empty-note">No sales yet. Completed sales will appear here.</p>
            )}
          </div>
        </article>

        <article className="report-panel">
          <header>
            <Boxes size={20} />
            <strong>Inventory health</strong>
          </header>
          <div className="inventory-health">
            <div>
              <span>Cost value</span>
              <strong>{formatMoney(report.inventoryCost)}</strong>
            </div>
            <div>
              <span>Retail value</span>
              <strong>{formatMoney(report.inventoryRetail)}</strong>
            </div>
            <div>
              <span>Low stock</span>
              <strong>{report.lowStock.length}</strong>
            </div>
          </div>
          <div className="report-list compact">
            {report.lowStock.slice(0, 4).map((product) => (
              <div key={product.id}>
                <span>{product.name}</span>
                <strong>{product.stock}</strong>
                <small>Alert at {product.lowStockThreshold}</small>
              </div>
            ))}
            {!report.lowStock.length && <p className="empty-note">Stock levels are healthy.</p>}
          </div>
        </article>

        <article className="report-panel">
          <header>
            <BarChart3 size={20} />
            <strong>Counter sales</strong>
          </header>
          <div className="report-list">
            {report.counterBreakdown.length ? (
              report.counterBreakdown.map((item) => (
                <div key={item.name}>
                  <span>{item.name}</span>
                  <strong>{formatMoney(item.revenue)}</strong>
                  <small>{formatMoney(item.profit)} profit</small>
                </div>
              ))
            ) : (
              <p className="empty-note">Counter sales will appear after checkout.</p>
            )}
          </div>
        </article>

        <article className="report-panel">
          <header>
            <ReceiptText size={20} />
            <strong>Recent stock activity</strong>
          </header>
          <div className="report-list">
            {inventoryMovements.slice(0, 5).map((movement) => (
              <div key={movement.id}>
                <span>{movement.productName}</span>
                <strong>{movement.quantityChange > 0 ? "+" : ""}{movement.quantityChange}</strong>
                <small>{movement.reason ?? movement.movementType} · {formatDateTime(movement.createdAt)}</small>
              </div>
            ))}
            {!inventoryMovements.length && <p className="empty-note">No stock movements yet.</p>}
          </div>
        </article>
      </div>
    </section>
  );
}
