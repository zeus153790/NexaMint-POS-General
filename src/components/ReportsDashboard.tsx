import { useLiveRefresh } from "../hooks/useLiveRefresh";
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
import { useT } from "../i18n/language";
import { createTranslator, type StringKey, type Translator } from "../i18n/strings";
import { isSupabaseUuid } from "../services/catalogService";
import { getFinancialProfitLoss, getUnifiedExpenseTotals } from "../services/financialService";
import { listStoreOperatingExpenses } from "../services/myanmarRetailService";
import { getReportSplits, getReportTotals, type ReportSplits, type ReportTotals } from "../services/ownerOpsService";
import { previousReportRange, reportDetailMayBeIncomplete } from "../utils/reportTotals";
import { unifiedFromProfitLoss, type UnifiedExpenseTotals } from "../utils/expenseTotals";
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
  const text = typeof value === "string" && /^\s*[=+\-@\t\r|]/.test(value) ? `'${value}` : String(value);
  if (/[",\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function expenseCategoryLabel(value: OperatingExpense["category"], t: Translator) {
  // Same category set as the drawer-payout categories, so reuse those keys.
  const labels: Record<OperatingExpense["category"], StringKey> = {
    rent: "payout.catRent",
    staff: "payout.catStaff",
    utilities: "payout.catUtilities",
    transport: "payout.catTransport",
    supplies: "payout.catSupplies",
    marketing: "payout.catMarketing",
    repairs: "payout.catRepairs",
    tax_fees: "payout.catTaxFees",
    other: "payout.catOther"
  };
  return t(labels[value]);
}

function expensePaymentLabel(value: OperatingExpense["paymentMethod"], t: Translator) {
  // Wallet brand names stay as-is; only cash / bank transfer / external translate.
  const labels: Record<OperatingExpense["paymentMethod"], string> = {
    cash: t("pay.cash"),
    mmqr: "MMQR",
    kbzpay: "KBZPay",
    wavepay: "WavePay",
    aya_pay: "AYA Pay",
    cb_pay: "CB Pay",
    bank_transfer: t("owner.bankTransfer"),
    external: t("owner.externalFunds")
  };
  return labels[value];
}

function movementTypeLabel(value: string, t: Translator) {
  const labels: Record<string, StringKey> = {
    receive: "stock.movementReceive",
    adjustment: "stock.movementAdjustment",
    sale: "stock.movementSale",
    return: "stock.movementReturn",
    transfer: "stock.movementTransfer"
  };
  const key = labels[value];
  return key ? t(key) : value;
}

export function ReportsDashboard() {
  const t = useT();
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
  // Render cap: the ledger can hold 5,000 rows; only the first page becomes
  // DOM nodes, "show more" reveals the next page of the same filtered list.
  const [visibleTransactionLimit, setVisibleTransactionLimit] = useState(100);
  const [offlineAttention, setOfflineAttention] = useState({ sales: 0, catalog: 0, failed: 0 });
  const [operatingExpenses, setOperatingExpenses] = useState<OperatingExpense[]>([]);
  const [unifiedExpenses, setUnifiedExpenses] = useState<UnifiedExpenseTotals | undefined>();
  const [expenseLedgerState, setExpenseLedgerState] = useState<"idle" | "loading" | "ready" | "error" | "local">("idle");
  const [expenseLedgerMessage, setExpenseLedgerMessage] = useState("");
  const [splits, setSplits] = useState<ReportSplits | undefined>();
  const [splitsUnavailable, setSplitsUnavailable] = useState(false);
  // Batch B F8: headline totals from the server (Finances formulas,
  // uncapped); client ledger only drives breakdowns/detail.
  const [serverTotals, setServerTotals] = useState<ReportTotals | undefined>();
  const [prevServerTotals, setPrevServerTotals] = useState<ReportTotals | undefined>();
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
        failed: transactions.filter((transaction) => transaction.syncStatus === "failed" || transaction.syncStatus === "dead_letter").length + catalogOperations.filter((operation) => operation.syncStatus === "failed").length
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

  // One expense source for Reports net profit and Finances P&L: accrual
  // Finances expenses + legacy/drawer entries - other income. Unified RPC
  // first (works even when expense_management is off); pre-migration, fall
  // back to the Finances P&L RPC, which already sums both ledgers.
  const loadUnifiedExpenses = useCallback(
    async (startDate: string, endDate: string): Promise<UnifiedExpenseTotals | undefined> => {
      const unified = await getUnifiedExpenseTotals(activeStoreId, startDate, endDate, activeBranchId);
      if (unified.data) return unified.data;
      const profitLoss = await getFinancialProfitLoss(activeStoreId, startDate, endDate, activeBranchId);
      if (profitLoss.data) return unifiedFromProfitLoss(profitLoss.data);
      return undefined;
    },
    [activeBranchId, activeStoreId]
  );

  const refreshOperatingExpenses = useCallback(async () => {
    if (!hasRemoteExpenseLedger) {
      setOperatingExpenses([]);
      setUnifiedExpenses(undefined);
      setExpenseLedgerState("local");
      setExpenseLedgerMessage("");
      return;
    }
    const prevRange = previousReportRange(
      activeReportDateRange.startDate, activeReportDateRange.endDate);
    const [result, unified, splitsResult, totalsResult, prevTotalsResult] = await Promise.all([
      listStoreOperatingExpenses(activeStoreId, {
        branchId: activeBranchId,
        startDate: activeReportDateRange.startDate,
        endDate: activeReportDateRange.endDate
      }),
      loadUnifiedExpenses(activeReportDateRange.startDate, activeReportDateRange.endDate),
      getReportSplits({
        storeId: activeStoreId,
        startDate: activeReportDateRange.startDate,
        endDate: activeReportDateRange.endDate,
        branchId: activeBranchId
      }),
      getReportTotals({
        storeId: activeStoreId,
        startDate: activeReportDateRange.startDate,
        endDate: activeReportDateRange.endDate,
        branchId: activeBranchId
      }),
      getReportTotals({
        storeId: activeStoreId,
        startDate: prevRange.prevStart,
        endDate: prevRange.prevEnd,
        branchId: activeBranchId
      })
    ]);
    setSplits(splitsResult.data);
    setSplitsUnavailable(Boolean(splitsResult.unavailable));
    setServerTotals(totalsResult.data);
    setPrevServerTotals(prevTotalsResult.data);
    if (result.expenses) setOperatingExpenses(result.expenses);
    if (unified) {
      setUnifiedExpenses(unified);
      setExpenseLedgerState("ready");
      return;
    }
    setUnifiedExpenses(undefined);
    setExpenseLedgerState("error");
    setExpenseLedgerMessage(result.error ?? result.skippedReason ?? t("reports.expenseLoadFailed"));
  }, [activeBranchId, activeReportDateRange.endDate, activeReportDateRange.startDate, activeStoreId, hasRemoteExpenseLedger, loadUnifiedExpenses, t]);

  // Sales come via App activity polling (45s); expenses poll here too so
  // reports stay current across devices without manual refresh.
  useLiveRefresh(refreshOperatingExpenses, { intervalMs: 45000 });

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

  const previousPeriod = useMemo(() => {
    const { startDate, endDate } = activeReportDateRange;
    const dayMs = 86_400_000;
    const start = Date.parse(`${startDate}T00:00:00Z`);
    const end = Date.parse(`${endDate}T00:00:00Z`);
    const lengthDays = Math.max(1, Math.round((end - start) / dayMs) + 1);
    const prevEnd = new Date(start - dayMs).toISOString().slice(0, 10);
    const prevStart = new Date(start - lengthDays * dayMs).toISOString().slice(0, 10);
    const entries = salesLedger.filter((entry) => {
      const createdAt = yangonBusinessDate(new Date(entry.createdAt));
      const category = productMeta.get(entry.productId)?.category ?? "Manual";
      return createdAt >= prevStart && createdAt <= prevEnd &&
        (counterFilter === "all" || entry.counterId === counterFilter) &&
        (categoryFilter === "all" || category === categoryFilter);
    });
    const revenue = entries.reduce((sum, entry) => sum + entry.revenue, 0);
    const grossProfit = entries.reduce((sum, entry) => sum + entry.grossProfit, 0);
    const saleCount = new Set(entries.map((entry) => entry.transactionId ?? `${entry.createdAt}:${entry.id}`)).size;
    const fullScope = counterFilter === "all" && categoryFilter === "all";
    if (fullScope && prevServerTotals) {
      return {
        prevStart, prevEnd,
        revenue: prevServerTotals.revenue,
        grossProfit: prevServerTotals.grossProfit,
        saleCount: prevServerTotals.transactionCount
      };
    }
    return { prevStart, prevEnd, revenue, grossProfit, saleCount };
  }, [activeReportDateRange, categoryFilter, counterFilter, prevServerTotals, productMeta, salesLedger]);

  const report = useMemo(() => {
    const fullScopeTotals = counterFilter === "all" && categoryFilter === "all"
      ? serverTotals : undefined;
    const revenue = fullScopeTotals?.revenue
      ?? filteredLedger.reduce((sum, entry) => sum + entry.revenue, 0);
    const cost = fullScopeTotals?.costOfGoodsSold
      ?? filteredLedger.reduce((sum, entry) => sum + entry.cost, 0);
    const grossProfit = revenue - cost;
    const quantitySold = fullScopeTotals?.quantitySold
      ?? filteredLedger.reduce((sum, entry) => sum + entry.quantity, 0);
    const saleCount = fullScopeTotals?.transactionCount ?? new Set(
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
    const operatingExpenseTotal = canCalculateNetProfit ? unifiedExpenses?.deduction ?? 0 : 0;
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
  }, [categoryFilter, counterFilter, counters, expenseLedgerState, filteredLedger, productMeta, products, serverTotals, unifiedExpenses]);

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
    daily: t("reports.daily"),
    monthly: t("reports.monthly"),
    yearly: t("reports.yearly"),
    custom: t("reports.custom")
  };

  const downloadCsv = async (downloadRange: ReportRange = range) => {
    // Exported CSV stays English (stable spreadsheet format) even when the
    // terminal UI is Burmese.
    const enT = createTranslator("en");
    const entries = entriesForRange(downloadRange);
    const csvRange = reportDateRange(downloadRange, customFrom, customTo);
    const csvServerTotals = counterFilter === "all" && categoryFilter === "all"
      ? (await getReportTotals({
          storeId: activeStoreId,
          startDate: csvRange.startDate,
          endDate: csvRange.endDate,
          branchId: activeBranchId
        })).data
      : undefined;
    const revenue = csvServerTotals?.revenue
      ?? entries.reduce((sum, entry) => sum + entry.revenue, 0);
    const cost = csvServerTotals?.costOfGoodsSold
      ?? entries.reduce((sum, entry) => sum + entry.cost, 0);
    const counterLabel = counters.find((counter) => counter.id === counterFilter)?.name ?? enT("owner.allCounters");
    const dateRange = reportDateRange(downloadRange, customFrom, customTo);
    let exportExpenses: OperatingExpense[] = [];
    let expenseExportMessage = "";
    let exportUnified: UnifiedExpenseTotals | undefined;

    if (hasRemoteExpenseLedger) {
      const [expenseResult, unified] = await Promise.all([
        listStoreOperatingExpenses(activeStoreId, {
          branchId: activeBranchId,
          startDate: dateRange.startDate,
          endDate: dateRange.endDate
        }),
        loadUnifiedExpenses(dateRange.startDate, dateRange.endDate)
      ]);
      if (expenseResult.expenses) exportExpenses = expenseResult.expenses;
      exportUnified = unified;
      if (!unified) {
        expenseExportMessage = expenseResult.error ?? expenseResult.skippedReason ?? "Operating expense data could not be loaded.";
      }
    } else {
      expenseExportMessage = "Operating expense data is available after this shop connects to Supabase.";
    }

    const canCalculateExportNet = counterFilter === "all" && categoryFilter === "all" && !expenseExportMessage;
    const operatingExpenseTotal = canCalculateExportNet ? exportUnified?.deduction ?? 0 : 0;
    const netProfit = revenue - cost - operatingExpenseTotal;
    const summaryRows = [
      ["NexaMint POS Report", enT(`reports.${downloadRange}` as StringKey)],
      ["Branch", activeBranchName],
      ["Business date range", `${dateRange.startDate} to ${dateRange.endDate}`],
      ["Counter", counterLabel],
      ["Category", categoryFilter === "all" ? enT("owner.allCategories") : categoryFilter],
      ["Revenue", revenue],
      ["Cost", cost],
      ["Gross Profit", revenue - cost],
      ["Operating Expenses (Finances + legacy - other income, same as Finances P&L)", canCalculateExportNet ? operatingExpenseTotal : "Not allocated for this report scope"],
      ...(canCalculateExportNet && exportUnified
        ? [
            ["Finances (accrual) operating expenses", exportUnified.accrualOperating],
            ["Finances other expenses", exportUnified.accrualOther],
            ["Legacy/drawer operating expenses", exportUnified.legacyOperating],
            ["Other income", exportUnified.otherIncome]
          ]
        : []),
      ["Net Profit", canCalculateExportNet ? netProfit : "Not calculated for this report scope"],
      ...(expenseExportMessage ? [["Expense ledger note", expenseExportMessage]] : []),
      ...(reportDetailMayBeIncomplete({
          truncated: activityTruncated,
          startDate: csvRange.startDate,
          today: yangonBusinessDate(new Date())
        })
        ? [["Detail note", csvServerTotals
            ? "Summary totals are server totals (same as Finances). Detail rows below are capped at 5000 lines / 180 days and may be incomplete for older periods."
            : "Detail is capped at 5000 lines / 180 days; totals for older periods may be incomplete."]]
        : []),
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
      expenseCategoryLabel(expense.category, enT),
      expense.description,
      expense.cashShiftId ? "Manager cash drawer payout" : "Owner ledger entry",
      expensePaymentLabel(expense.paymentMethod, enT),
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
        <div className="report-segment" aria-label={t("reports.dateRangeLabel")}>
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
            <option value="all">{t("owner.allCounters")}</option>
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
            <option value="all">{t("owner.allCategories")}</option>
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
          {t("owner.downloadCsv")}
        </button>

        <div className="quick-downloads">
          <button type="button" onClick={() => void downloadCsv("daily")}>{t("reports.daily")}</button>
          <button type="button" onClick={() => void downloadCsv("monthly")}>{t("reports.monthly")}</button>
          <button type="button" onClick={() => void downloadCsv("yearly")}>{t("reports.yearly")}</button>
          <button type="button" onClick={() => void downloadCsv("custom")}>{t("reports.custom")}</button>
        </div>
      </div>

      {reportDetailMayBeIncomplete({
        truncated: activityTruncated,
        startDate: activeReportDateRange.startDate,
        today: yangonBusinessDate(new Date())
      }) && (
        <p className="open-orders-notice" role="status">
          <CircleAlert size={17} />
          {serverTotals && counterFilter === "all" && categoryFilter === "all"
            ? t("reports.detailCappedServerTotals")
            : t("reports.detailCappedTotals")}
        </p>
      )}

      <div className="reports-grid">
        <article className="report-card">
          <CircleDollarSign size={20} />
          <span>{t("owner.revenue")}</span>
          <strong>{formatMoney(report.revenue)}</strong>
          <small>{t("owner.salesCount", { count: report.saleCount })}</small>
        </article>
        <article className="report-card warning">
          <Boxes size={20} />
          <span>{t("reports.totalCost")}</span>
          <strong>{formatMoney(report.cost)}</strong>
          <small>{t("reports.ofRevenue", { percent: percent(costRatio) })}</small>
        </article>
        <article className="report-card success">
          <TrendingUp size={20} />
          <span>{t("owner.grossProfit")}</span>
          <strong>{formatMoney(report.grossProfit)}</strong>
          <small>{t("reports.marginValue", { percent: percent(report.margin) })}</small>
        </article>
        <article className="report-card expense-card">
          <CircleDollarSign size={20} />
          <span>{t("owner.operatingExpenses")}</span>
          <strong>{report.canCalculateNetProfit ? formatMoney(report.operatingExpenseTotal) : "--"}</strong>
          <small>{report.canCalculateNetProfit && unifiedExpenses ? t("reports.unifiedExpenseNote", { accrual: formatMoney(unifiedExpenses.accrualOperating + unifiedExpenses.accrualOther - unifiedExpenses.otherIncome), legacy: formatMoney(unifiedExpenses.legacyOperating) }) : t("reports.allCountersCategoriesRequired")}</small>
        </article>
        <article className={`report-card ${report.canCalculateNetProfit && report.netProfit >= 0 ? "success" : "warning"}`}>
          <TrendingUp size={20} />
          <span>{t("owner.netProfit")}</span>
          <strong>{report.canCalculateNetProfit ? formatMoney(report.netProfit) : "--"}</strong>
          <small>{report.canCalculateNetProfit ? t("reports.netMarginValue", { percent: percent(report.netMargin) }) : expenseLedgerState === "loading" ? t("reports.loadingExpenseLedger") : t("reports.expenseDataRequired")}</small>
        </article>
      </div>

      <div className="reports-layout">
        <article className="report-panel">
          <header>
            <BarChart3 size={20} />
            <strong>{t("reports.prevPeriod", { start: previousPeriod.prevStart, end: previousPeriod.prevEnd })}</strong>
          </header>
          <div className="breakdown-list">
            <div>
              <span>{t("owner.revenue")}</span>
              <strong>{formatMoney(previousPeriod.revenue)}</strong>
              <small>{previousPeriod.revenue > 0
                ? t("reports.vsPrev", { percent: `${report.revenue >= previousPeriod.revenue ? "+" : ""}${Math.round(((report.revenue - previousPeriod.revenue) / previousPeriod.revenue) * 100)}%` })
                : t("reports.transactions", { count: previousPeriod.saleCount })}</small>
            </div>
            <div>
              <span>{t("owner.grossProfit")}</span>
              <strong>{formatMoney(previousPeriod.grossProfit)}</strong>
              <small>{t("reports.transactions", { count: previousPeriod.saleCount })}</small>
            </div>
          </div>
        </article>
        <article className="report-panel">
          <header>
            <CircleDollarSign size={20} />
            <strong>{t("reports.paymentSplit")}</strong>
          </header>
          {splitsUnavailable ? (
            <p className="empty-note">{t("reports.splitsUnavailable")}</p>
          ) : splits?.paymentMethods.length ? (
            <div className="breakdown-list">
              {splits.paymentMethods.map((row) => (
                <div key={row.key}>
                  <span>{expensePaymentLabel(row.key as OperatingExpense["paymentMethod"], t)}</span>
                  <strong>{formatMoney(row.amount)}</strong>
                  <small>{t("reports.transactions", { count: row.count })}</small>
                </div>
              ))}
            </div>
          ) : (
            <p className="empty-note">{t("reports.splitsEmpty")}</p>
          )}
        </article>
        <article className="report-panel">
          <header>
            <TrendingUp size={20} />
            <strong>{t("reports.cashierSplit")}</strong>
          </header>
          {splitsUnavailable ? (
            <p className="empty-note">{t("reports.splitsUnavailable")}</p>
          ) : splits?.cashiers.length ? (
            <div className="breakdown-list">
              {splits.cashiers.map((row) => (
                <div key={row.key}>
                  <span>{row.key}</span>
                  <strong>{formatMoney(row.amount)}</strong>
                  <small>{t("reports.transactions", { count: row.count })}</small>
                </div>
              ))}
            </div>
          ) : (
            <p className="empty-note">{t("reports.splitsEmpty")}</p>
          )}
        </article>
      </div>

      <article className="owner-action-center">
        <header>
          <CircleAlert size={20} />
          <div>
            <strong>{t("reports.actionCenter")}</strong>
            <span>{t("reports.actionCenterHint")}</span>
          </div>
        </header>
        <div className="owner-action-list">
          {activityTruncated && (
            <div className="owner-action warning">
              <CircleAlert size={18} />
              <span>
                <strong>{t("reports.historyIncompleteTitle")}</strong> {t("reports.historyIncompleteBody")}
              </span>
            </div>
          )}
          {report.lowStock.length > 0 && (
            <div className="owner-action warning">
              <Boxes size={18} />
              <span><strong>{t("reports.lowStockAction", { count: report.lowStock.length })}</strong></span>
            </div>
          )}
          {(offlineAttention.sales > 0 || offlineAttention.catalog > 0) && (
            <div className={`owner-action ${offlineAttention.failed > 0 ? "danger" : "info"}`}>
              <CloudOff size={18} />
              <span>
                <strong>{offlineAttention.failed > 0 ? t("reports.syncIssues", { count: offlineAttention.failed }) : t("reports.offlineWaiting")}</strong>
                {offlineAttention.sales > 0 ? ` ${t("reports.syncSalesPart", { count: offlineAttention.sales })}` : ""}
                {offlineAttention.catalog > 0 ? ` ${t("reports.syncCatalogPart", { count: offlineAttention.catalog })}` : ""}
              </span>
            </div>
          )}
          {expenseLedgerState === "error" && (
            <div className="owner-action warning">
              <CircleDollarSign size={18} />
              <span><strong>{t("reports.expenseLedgerUnavailable")}</strong> {expenseLedgerMessage}</span>
            </div>
          )}
          {!hasRemoteExpenseLedger && (
            <div className="owner-action info">
              <CircleDollarSign size={18} />
              <span><strong>{t("reports.netNeedsLedgerTitle")}</strong> {t("reports.netNeedsLedgerBody")}</span>
            </div>
          )}
          {filteredProfitScope && (
            <div className="owner-action info">
              <Filter size={18} />
              <span><strong>{t("reports.filteredGrossTitle")}</strong> {t("reports.filteredGrossBody")}</span>
            </div>
          )}
          {!activityTruncated && report.lowStock.length === 0 && offlineAttention.sales === 0 && offlineAttention.catalog === 0 && report.canCalculateNetProfit && !filteredProfitScope && (
            <div className="owner-action success">
              <TrendingUp size={18} />
              <span><strong>{t("reports.todayClearTitle")}</strong> {t("reports.todayClearBody")}</span>
            </div>
          )}
        </div>
      </article>

      <div className="reports-layout">
        <article className="report-panel report-wide">
          <header>
            <BarChart3 size={20} />
            <strong>{t("reports.profitBreakdown")}</strong>
          </header>
          <div className="breakdown-list">
            <div>
              <span>{t("owner.revenue")}</span>
              <strong>{formatMoney(report.revenue)}</strong>
              <i style={{ "--bar-width": "100%" } as CSSProperties} />
            </div>
            <div className="cost">
              <span>{t("reports.costOfGoods")}</span>
              <strong>-{formatMoney(report.cost)}</strong>
              <i style={{ "--bar-width": `${Math.min(100, costRatio)}%` } as CSSProperties} />
            </div>
            <div className="profit">
              <span>{t("owner.grossProfit")}</span>
              <strong>{formatMoney(report.grossProfit)}</strong>
              <i style={{ "--bar-width": `${Math.min(100, profitRatio)}%` } as CSSProperties} />
            </div>
            {report.canCalculateNetProfit ? (
              <>
                <div className="expense">
                  <span>{t("owner.operatingExpenses")}</span>
                  <strong>{report.operatingExpenseTotal >= 0 ? "-" : "+"}{formatMoney(Math.abs(report.operatingExpenseTotal))}</strong>
                  <i style={{ "--bar-width": `${Math.min(100, operatingExpenseRatio)}%` } as CSSProperties} />
                </div>
                <div className="net">
                  <span>{t("owner.netProfit")}</span>
                  <strong>{formatMoney(report.netProfit)}</strong>
                  <i style={{ "--bar-width": `${Math.min(100, Math.max(0, netProfitRatio))}%` } as CSSProperties} />
                </div>
              </>
            ) : (
              <p className="profit-scope-note">
                {filteredProfitScope
                  ? t("reports.netHiddenFiltered")
                  : expenseLedgerState === "loading"
                    ? t("reports.loadingLedgerBeforeNet")
                    : t("reports.connectLedgerForNet")}
              </p>
            )}
          </div>
        </article>

        <article className="report-panel report-wide transaction-history">
          <header>
            <ReceiptText size={20} />
            <strong>{t("reports.transactionHistory")}</strong>
            <span>{t("owner.salesCount", { count: filteredTransactions.length })}</span>
          </header>

          <div className="transaction-workspace">
            <section className="transaction-list-panel">
              <div className="transaction-toolbar">
                <label className="transaction-search">
                  <Search size={17} />
                  <input
                    value={transactionQuery}
                    onChange={(event) => setTransactionQuery(event.target.value)}
                    placeholder={t("reports.searchPlaceholder")}
                  />
                </label>
                <button type="button" onClick={() => void downloadCsv(range)}>
                  <Download size={17} />
                  {t("reports.export")}
                </button>
              </div>

              <div className="transaction-table-wrap">
                <table className="transaction-table">
                  <thead>
                    <tr>
                      <th>{t("pay.receipt")}</th>
                      <th>{t("owner.time")}</th>
                      <th>{t("reports.items")}</th>
                      <th>{t("reports.profit")}</th>
                      <th>{t("cart.total")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredTransactions.slice(0, visibleTransactionLimit).map((transaction) => (
                      <tr
                        key={transaction.key}
                        className={selectedTransaction?.key === transaction.key ? "active" : ""}
                        onClick={() => setSelectedTransactionKey(transaction.key)}
                      >
                        <td>
                          <strong>{transaction.orderId}</strong>
                          <span className="status-chip">{t("orders.completed")}</span>
                        </td>
                        <td>{formatDateTime(transaction.createdAt)}</td>
                        <td>{transaction.quantity}</td>
                        <td>{formatMoney(transaction.grossProfit)}</td>
                        <td>{formatMoney(transaction.revenue)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!filteredTransactions.length && <p className="empty-note">{t("reports.noTransactions")}</p>}
                {filteredTransactions.length > visibleTransactionLimit && (
                  <button
                    type="button"
                    className="transaction-show-more"
                    onClick={() => setVisibleTransactionLimit((limit) => limit + 100)}
                  >
                    {t("sell.showMoreProducts", {
                      remaining: filteredTransactions.length - visibleTransactionLimit
                    })}
                  </button>
                )}
              </div>
            </section>

            <aside className="transaction-detail">
              {selectedTransaction ? (
                <>
                  <div className="receipt-head">
                    <span>{t("pay.receipt")}</span>
                    <strong>{selectedTransaction.orderId}</strong>
                    <small>{formatDateTime(selectedTransaction.createdAt)}</small>
                  </div>
                  <div className="receipt-lines">
                    {selectedTransaction.items.map((item) => (
                      <div key={item.id}>
                        <span>
                          <strong>{item.productName}</strong>
                          <small>{t("reports.skuSold", { sku: item.sku, quantity: item.quantity })}</small>
                        </span>
                        <strong>{formatMoney(item.revenue)}</strong>
                      </div>
                    ))}
                  </div>
                  <div className="receipt-summary">
                    <div>
                      <span>{t("reports.totalCost")}</span>
                      <strong>{formatMoney(selectedTransaction.cost)}</strong>
                    </div>
                    <div>
                      <span>{t("owner.grossProfit")}</span>
                      <strong>{formatMoney(selectedTransaction.grossProfit)}</strong>
                    </div>
                    <div>
                      <span>{t("reports.totalSale")}</span>
                      <strong>{formatMoney(selectedTransaction.revenue)}</strong>
                    </div>
                  </div>
                </>
              ) : (
                <p className="empty-note">{t("reports.completeSaleHint")}</p>
              )}
            </aside>
          </div>
        </article>

        <article className="report-panel">
          <header>
            <PackageSearch size={20} />
            <strong>{t("reports.topProducts")}</strong>
          </header>
          <div className="report-list">
            {report.topProducts.length ? (
              report.topProducts.map((item) => (
                <div key={`${item.name}-${item.counter}`}>
                  <span>{item.name}</span>
                  <strong>{formatMoney(item.profit)}</strong>
                  <small>
                    {t("reports.topProductMeta", {
                      quantity: item.quantity,
                      counter: item.counter,
                      category: item.category,
                      revenue: formatMoney(item.revenue)
                    })}
                  </small>
                </div>
              ))
            ) : (
              <p className="empty-note">{t("reports.noSalesYet")}</p>
            )}
          </div>
        </article>

        <article className="report-panel">
          <header>
            <Boxes size={20} />
            <strong>{t("owner.inventoryHealth")}</strong>
          </header>
          <p className="inventory-value-note">{t("reports.valuationNote")}</p>
          <div className="inventory-health">
            <div>
              <span>{t("owner.inventoryCostValue")}</span>
              <strong>{formatMoney(report.inventoryCost)}</strong>
            </div>
            <div>
              <span>{t("owner.inventoryRetailValue")}</span>
              <strong>{formatMoney(report.inventoryRetail)}</strong>
            </div>
            <div>
              <span>{t("owner.potentialGrossProfit")}</span>
              <strong>{formatMoney(report.potentialGrossProfit)}</strong>
            </div>
            <div>
              <span>{t("owner.stockMargin")}</span>
              <strong>{percent(report.stockMargin)}</strong>
            </div>
            <div>
              <span>{t("owner.totalStockQuantity")}</span>
              <strong>{report.totalStock.toLocaleString("en-US")}</strong>
            </div>
            <div>
              <span>{t("owner.lowStock")}</span>
              <strong>{report.lowStock.length}</strong>
            </div>
            <div>
              <span>{t("sell.outOfStock")}</span>
              <strong>{report.outOfStock.length}</strong>
            </div>
          </div>
          <div className="report-list compact">
            {report.lowStock.slice(0, 4).map((product) => (
              <div key={product.id}>
                <span>{product.name}</span>
                <strong>{product.stock}</strong>
                <small>{t("owner.alertAt", { count: product.lowStockThreshold })}</small>
              </div>
            ))}
            {!report.lowStock.length && <p className="empty-note">{t("reports.stockHealthy")}</p>}
          </div>
        </article>

        <article className="report-panel">
          <header>
            <BarChart3 size={20} />
            <strong>{t("reports.counterSales")}</strong>
          </header>
          <div className="report-list">
            {report.counterBreakdown.length ? (
              report.counterBreakdown.map((item) => (
                <div key={item.name}>
                  <span>{item.name}</span>
                  <strong>{formatMoney(item.revenue)}</strong>
                  <small>{t("reports.profitAmount", { amount: formatMoney(item.profit) })}</small>
                </div>
              ))
            ) : (
              <p className="empty-note">{t("reports.counterSalesEmpty")}</p>
            )}
          </div>
        </article>

        <article className="report-panel">
          <header>
            <CircleDollarSign size={20} />
            <strong>{t("owner.operatingExpenses")}</strong>
          </header>
          <div className="report-list">
            {expenseLedgerState === "ready" && operatingExpenses.filter((expense) => expense.status === "active").slice(0, 5).map((expense) => (
              <div key={expense.id}>
                <span>{expense.description}</span>
                <strong>-{formatMoney(expense.amount)}</strong>
                <small>
                  {expense.cashShiftId
                    ? t("reports.expenseMetaPayout", {
                        category: expenseCategoryLabel(expense.category, t),
                        date: expense.expenseDate,
                        method: expensePaymentLabel(expense.paymentMethod, t)
                      })
                    : `${expenseCategoryLabel(expense.category, t)} · ${expense.expenseDate} · ${expensePaymentLabel(expense.paymentMethod, t)}`}
                </small>
              </div>
            ))}
            {expenseLedgerState === "ready" && !operatingExpenses.some((expense) => expense.status === "active") && (
              <p className="empty-note">{t("reports.noActiveExpenses")}</p>
            )}
            {expenseLedgerState === "loading" && <p className="empty-note">{t("reports.loadingLedgerDots")}</p>}
            {expenseLedgerState === "error" && <p className="empty-note">{expenseLedgerMessage || t("reports.ledgerLoadFailed")}</p>}
            {expenseLedgerState === "local" && <p className="empty-note">{t("reports.connectForExpenses")}</p>}
          </div>
        </article>

        <article className="report-panel">
          <header>
            <ReceiptText size={20} />
            <strong>{t("reports.recentStockActivity")}</strong>
          </header>
          <div className="report-list">
            {inventoryMovements.slice(0, 5).map((movement) => (
              <div key={movement.id}>
                <span>{movement.productName}</span>
                <strong>{movement.quantityChange > 0 ? "+" : ""}{movement.quantityChange}</strong>
                <small>{movement.reason ?? movementTypeLabel(movement.movementType, t)} · {formatDateTime(movement.createdAt)}</small>
              </div>
            ))}
            {!inventoryMovements.length && <p className="empty-note">{t("reports.noStockMovements")}</p>}
          </div>
        </article>
      </div>
    </section>
  );
}
