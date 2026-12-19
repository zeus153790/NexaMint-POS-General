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
import { isSupabaseUuid } from "../services/catalogService";
import { listStoreOperatingExpenses } from "../services/myanmarRetailService";
import { getQueuedCatalogOperations, getQueuedTransactions } from "../services/offlineQueue";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import type { OperatingExpense } from "../types/pos";
import { formatDateTime, formatMoney, yangonBusinessDate } from "../utils/currency";

type ReportRange = "daily" | "monthly" | "yearly" | "custom";

function percent(value: number) {
  if (!Number.isFinite(value)) {
    return "0%";
  }
  return `${Math.round(value)}%`;
}

function lastDayOfMonth(year: number, month: number) {
  return String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, "0");
}

function reportDateRange(range: ReportRange, customFrom: string, customTo: string) {
  const today = yangonBusinessDate(new Date());
  if (range === "daily") {
    return { startDate: today, endDate: today };
  }

  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  if (range === "monthly") {
    return { startDate: `${today.slice(0, 8)}01`, endDate: `${today.slice(0, 8)}${lastDayOfMonth(year, month)}` };
  }
  if (range === "yearly") {
    return { startDate: `${year}-01-01`, endDate: `${year}-12-31` };
  }

  const startDate = customFrom || "1970-01-01";
  const endDate = customTo || today;
  return startDate <= endDate ? { startDate, endDate } : { startDate: endDate, endDate: startDate };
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

function expenseCategoryLabel(value: OperatingExpense["category"]) {
  return value === "tax_fees" ? "Tax and fees" : value.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function expensePaymentLabel(value: OperatingExpense["paymentMethod"]) {
  const labels: Record<OperatingExpense["paymentMethod"], string> = {
    cash: "Cash",
    mmqr: "MMQR",
    kbzpay: "KBZPay",
    wavepay: "WavePay",
    aya_pay: "AYA Pay",
    cb_pay: "CB Pay",
    bank_transfer: "Bank transfer",
    external: "External funds"
  };
  return labels[value];
}

export function ReportsDashboard() {
  const products = usePOSStore((state) => state.products);
  const counters = usePOSStore((state) => state.counters);
  const salesLedger = usePOSStore((state) => state.salesLedger);
  const inventoryMovements = usePOSStore((state) => state.inventoryMovements);
  const activityTruncated = usePOSStore((state) => state.activityTruncated);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const clients = usePOSStore((state) => state.clients);
  const branches = usePOSStore((state) => state.branches);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const [range, setRange] = useState<ReportRange>("daily");
  const [customFrom, setCustomFrom] = useState(yangonBusinessDate(new Date()));
  const [customTo, setCustomTo] = useState(yangonBusinessDate(new Date()));
  const [counterFilter, setCounterFilter] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [transactionQuery, setTransactionQuery] = useState("");
  const [selectedTransactionKey, setSelectedTransactionKey] = useState("");
  const [offlineAttention, setOfflineAttention] = useState({ sales: 0, catalog: 0, failed: 0 });
  const [operatingExpenses, setOperatingExpenses] = useState<OperatingExpense[]>([]);
  const [expenseLedgerState, setExpenseLedgerState] = useState<"idle" | "loading" | "ready" | "error" | "local">("idle");
  const [expenseLedgerMessage, setExpenseLedgerMessage] = useState("");
  const activeStoreId = clients.find((client) => client.id === activeClientId)?.storeId ?? activeClientId;
  const activeReportDateRange = useMemo(
    () => reportDateRange(range, customFrom, customTo),
    [customFrom, customTo, range]
  );
  const hasRemoteExpenseLedger =
    isSupabaseConfigured && isSupabaseUuid(activeStoreId) && isSupabaseUuid(activeBranchId);
  const activeBranchName = branches.find((branch) => branch.id === activeBranchId)?.name ?? "Current branch";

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

  useEffect(() => {
    let cancelled = false;
    if (!hasRemoteExpenseLedger) {
      setOperatingExpenses([]);
      setExpenseLedgerState("local");
      setExpenseLedgerMessage("");
      return () => {
        cancelled = true;
      };
    }

    setExpenseLedgerState("loading");
    setExpenseLedgerMessage("");
    void listStoreOperatingExpenses(activeStoreId, {
      branchId: activeBranchId,
      startDate: activeReportDateRange.startDate,
      endDate: activeReportDateRange.endDate
    }).then((result) => {
      if (cancelled) {
        return;
      }
      if (result.expenses) {
        setOperatingExpenses(result.expenses);
        setExpenseLedgerState("ready");
        return;
      }
      setOperatingExpenses([]);
      setExpenseLedgerState("error");
      setExpenseLedgerMessage(result.error ?? result.skippedReason ?? "Could not load operating expenses.");
    });

    return () => {
      cancelled = true;
    };
  }, [activeBranchId, activeReportDateRange.endDate, activeReportDateRange.startDate, activeStoreId, hasRemoteExpenseLedger]);

  const productMeta = useMemo(
    () => new Map(products.map((product) => [product.id, { category: product.category, counterId: product.counterId }])),
    [products]
  );

  const categories = useMemo(
    () => Array.from(new Set(products.map((product) => product.category || "General"))).sort(),
    [products]
  );

  const entriesForRange = (selectedRange: ReportRange) => {
    const { startDate, endDate } = reportDateRange(selectedRange, customFrom, customTo);
    return salesLedger.filter((entry) => {
      const createdAt = yangonBusinessDate(new Date(entry.createdAt));
      const category = productMeta.get(entry.productId)?.category ?? "Manual";
      const matchesDate = createdAt >= startDate && createdAt <= endDate;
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
    const totalStock = products.reduce((sum, product) => sum + Math.max(0, product.stock), 0);
    const potentialGrossProfit = inventoryRetail - inventoryCost;
    const stockMargin = inventoryRetail > 0 ? (potentialGrossProfit / inventoryRetail) * 100 : 0;
    const lowStock = products.filter((product) => product.stock > 0 && product.stock <= product.lowStockThreshold);
    const outOfStock = products.filter((product) => product.stock <= 0);
    const margin = revenue > 0 ? (grossProfit / revenue) * 100 : 0;
    const isFullProfitScope = counterFilter === "all" && categoryFilter === "all";
    const canCalculateNetProfit = isFullProfitScope && expenseLedgerState === "ready";
    const operatingExpenseTotal = canCalculateNetProfit
      ? operatingExpenses.reduce((sum, expense) => sum + (expense.status === "active" ? expense.amount : 0), 0)
      : 0;
    const netProfit = grossProfit - operatingExpenseTotal;
    const netMargin = revenue > 0 ? (netProfit / revenue) * 100 : 0;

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
      operatingExpenseTotal,
      netProfit,
      netMargin,
      canCalculateNetProfit,
      isFullProfitScope,
      quantitySold,
      saleCount,
      inventoryCost,
      inventoryRetail,
      totalStock,
      potentialGrossProfit,
      stockMargin,
      lowStock,
      outOfStock,
      margin,
      topProducts: Array.from(byProduct.values()).sort((a, b) => b.profit - a.profit).slice(0, 6),
      counterBreakdown: Array.from(byCounter.values()).sort((a, b) => b.revenue - a.revenue).slice(0, 5)
    };
  }, [categoryFilter, counterFilter, counters, expenseLedgerState, filteredLedger, operatingExpenses, productMeta, products]);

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
  const operatingExpenseRatio = report.revenue > 0 ? (report.operatingExpenseTotal / report.revenue) * 100 : 0;
  const netProfitRatio = report.revenue > 0 ? (report.netProfit / report.revenue) * 100 : 0;
  const filteredProfitScope = !report.isFullProfitScope;
  const rangeLabels: Record<ReportRange, string> = {
    daily: "Daily",
    monthly: "Monthly",
    yearly: "Yearly",
    custom: "Custom"
  };

  const downloadCsv = async (downloadRange: ReportRange = range) => {
    const entries = entriesForRange(downloadRange);
    const revenue = entries.reduce((sum, entry) => sum + entry.revenue, 0);
    const cost = entries.reduce((sum, entry) => sum + entry.cost, 0);
    const counterLabel = counters.find((counter) => counter.id === counterFilter)?.name ?? "All counters";
    const dateRange = reportDateRange(downloadRange, customFrom, customTo);
    let exportExpenses: OperatingExpense[] = [];
    let expenseExportMessage = "";

    if (hasRemoteExpenseLedger) {
      const expenseResult = await listStoreOperatingExpenses(activeStoreId, {
        branchId: activeBranchId,
        startDate: dateRange.startDate,
        endDate: dateRange.endDate
      });
      if (expenseResult.expenses) {
        exportExpenses = expenseResult.expenses;
      } else {
        expenseExportMessage = expenseResult.error ?? expenseResult.skippedReason ?? "Operating expense data could not be loaded.";
      }
    } else {
      expenseExportMessage = "Operating expense data is available after this shop connects to Supabase.";
    }

    const canCalculateExportNet = counterFilter === "all" && categoryFilter === "all" && !expenseExportMessage;
    const operatingExpenseTotal = canCalculateExportNet
      ? exportExpenses.reduce((sum, expense) => sum + (expense.status === "active" ? expense.amount : 0), 0)
      : 0;
    const netProfit = revenue - cost - operatingExpenseTotal;
    const summaryRows = [
      ["NexaMint POS Report", rangeLabels[downloadRange]],
      ["Branch", activeBranchName],
      ["Business date range", `${dateRange.startDate} to ${dateRange.endDate}`],
      ["Counter", counterLabel],
      ["Category", categoryFilter === "all" ? "All categories" : categoryFilter],
      ["Revenue", revenue],
      ["Cost", cost],
      ["Gross Profit", revenue - cost],
      ["Operating Expenses", canCalculateExportNet ? operatingExpenseTotal : "Not allocated for this report scope"],
      ["Net Profit", canCalculateExportNet ? netProfit : "Not calculated for this report scope"],
      ...(expenseExportMessage ? [["Expense ledger note", expenseExportMessage]] : []),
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
    const expenseRows = exportExpenses.map((expense) => [
      expense.expenseDate,
      expense.branchName ?? activeBranchName,
      expenseCategoryLabel(expense.category),
      expense.description,
      expense.cashShiftId ? "Manager cash drawer payout" : "Owner ledger entry",
      expensePaymentLabel(expense.paymentMethod),
      expense.paymentAccountLabel ?? "",
      expense.reference ?? "",
      expense.status,
      expense.amount,
      expense.voidReason ?? ""
    ]);
    const csv = [
      ...summaryRows,
      ["Time", "Product", "SKU", "Counter", "Category", "Qty", "Revenue", "Cost", "Gross Profit"],
      ...detailRows,
      [],
      ["Operating Expenses"],
      ["Date", "Branch", "Category", "Description", "Source", "Payment source", "Merchant account", "Reference", "Status", "Amount", "Void reason"],
      ...expenseRows
    ]
      .map((row) => row.map((cell) => csvCell(cell)).join(","))
      .join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `nexamint-pos-${downloadRange}-report-${yangonBusinessDate(new Date())}.csv`;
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

        <button className="report-download" type="button" onClick={() => void downloadCsv(range)}>
          <Download size={17} />
          Download CSV
        </button>

        <div className="quick-downloads">
          <button type="button" onClick={() => void downloadCsv("daily")}>Daily</button>
          <button type="button" onClick={() => void downloadCsv("monthly")}>Monthly</button>
          <button type="button" onClick={() => void downloadCsv("yearly")}>Yearly</button>
          <button type="button" onClick={() => void downloadCsv("custom")}>Custom</button>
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
        <article className="report-card expense-card">
          <CircleDollarSign size={20} />
          <span>Operating expenses</span>
          <strong>{report.canCalculateNetProfit ? formatMoney(report.operatingExpenseTotal) : "--"}</strong>
          <small>{report.canCalculateNetProfit ? `${percent(operatingExpenseRatio)} of revenue` : "All counters and categories required"}</small>
        </article>
        <article className={`report-card ${report.canCalculateNetProfit && report.netProfit >= 0 ? "success" : "warning"}`}>
          <TrendingUp size={20} />
          <span>Net profit</span>
          <strong>{report.canCalculateNetProfit ? formatMoney(report.netProfit) : "--"}</strong>
          <small>{report.canCalculateNetProfit ? `${percent(report.netMargin)} net margin` : expenseLedgerState === "loading" ? "Loading expense ledger" : "Expense data required"}</small>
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
          {activityTruncated && (
            <div className="owner-action warning">
              <CircleAlert size={18} />
              <span>
                <strong>Report history is incomplete.</strong> This shop has more sales/stock history than the
                app loads at once, so older periods may be missing from these totals. Recent days are unaffected.
              </span>
            </div>
          )}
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
          {expenseLedgerState === "error" && (
            <div className="owner-action warning">
              <CircleDollarSign size={18} />
              <span><strong>Operating expense ledger is unavailable.</strong> {expenseLedgerMessage}</span>
            </div>
          )}
          {!hasRemoteExpenseLedger && (
            <div className="owner-action info">
              <CircleDollarSign size={18} />
              <span><strong>Net profit needs a connected expense ledger.</strong> Connect this branch to Supabase before using owner net-profit reports.</span>
            </div>
          )}
          {filteredProfitScope && (
            <div className="owner-action info">
              <Filter size={18} />
              <span><strong>Filtered reports show gross profit.</strong> Net profit needs unallocated owner expenses, so it is shown only with all counters and categories selected.</span>
            </div>
          )}
          {!activityTruncated && report.lowStock.length === 0 && offlineAttention.sales === 0 && offlineAttention.catalog === 0 && report.canCalculateNetProfit && !filteredProfitScope && (
            <div className="owner-action success">
              <TrendingUp size={18} />
              <span><strong>Today is clear.</strong> Stock alerts, sync queues, and the selected profit view do not need action.</span>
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
            {report.canCalculateNetProfit ? (
              <>
                <div className="expense">
                  <span>Operating expenses</span>
                  <strong>-{formatMoney(report.operatingExpenseTotal)}</strong>
                  <i style={{ "--bar-width": `${Math.min(100, operatingExpenseRatio)}%` } as CSSProperties} />
                </div>
                <div className="net">
                  <span>Net profit</span>
                  <strong>{formatMoney(report.netProfit)}</strong>
                  <i style={{ "--bar-width": `${Math.min(100, Math.max(0, netProfitRatio))}%` } as CSSProperties} />
                </div>
              </>
            ) : (
              <p className="profit-scope-note">
                {filteredProfitScope
                  ? "Net profit is intentionally hidden for filtered product reports because owner expenses are not automatically allocated to one counter or category."
                  : expenseLedgerState === "loading"
                    ? "Loading the owner expense ledger before calculating net profit."
                    : "Connect and load the owner expense ledger to calculate net profit."}
              </p>
            )}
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
                <button type="button" onClick={() => void downloadCsv(range)}>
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
          <p className="inventory-value-note">Current stock valuation only. Potential value is not realized sales profit.</p>
          <div className="inventory-health">
            <div>
              <span>Inventory cost value</span>
              <strong>{formatMoney(report.inventoryCost)}</strong>
            </div>
            <div>
              <span>Inventory retail value</span>
              <strong>{formatMoney(report.inventoryRetail)}</strong>
            </div>
            <div>
              <span>Potential gross profit</span>
              <strong>{formatMoney(report.potentialGrossProfit)}</strong>
            </div>
            <div>
              <span>Stock margin</span>
              <strong>{percent(report.stockMargin)}</strong>
            </div>
            <div>
              <span>Total stock quantity</span>
              <strong>{report.totalStock.toLocaleString("en-US")}</strong>
            </div>
            <div>
              <span>Low stock</span>
              <strong>{report.lowStock.length}</strong>
            </div>
            <div>
              <span>Out of stock</span>
              <strong>{report.outOfStock.length}</strong>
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
            <CircleDollarSign size={20} />
            <strong>Operating expenses</strong>
          </header>
          <div className="report-list">
            {expenseLedgerState === "ready" && operatingExpenses.filter((expense) => expense.status === "active").slice(0, 5).map((expense) => (
              <div key={expense.id}>
                <span>{expense.description}</span>
                <strong>-{formatMoney(expense.amount)}</strong>
                <small>
                  {expenseCategoryLabel(expense.category)} · {expense.expenseDate} · {expensePaymentLabel(expense.paymentMethod)}
                  {expense.cashShiftId ? " · Manager drawer payout" : ""}
                </small>
              </div>
            ))}
            {expenseLedgerState === "ready" && !operatingExpenses.some((expense) => expense.status === "active") && (
              <p className="empty-note">No active operating expenses in this range.</p>
            )}
            {expenseLedgerState === "loading" && <p className="empty-note">Loading owner expense ledger...</p>}
            {expenseLedgerState === "error" && <p className="empty-note">{expenseLedgerMessage || "The expense ledger could not be loaded."}</p>}
            {expenseLedgerState === "local" && <p className="empty-note">Connect this branch to Supabase to record and report operating expenses.</p>}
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
