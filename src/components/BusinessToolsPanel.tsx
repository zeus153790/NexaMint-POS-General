import { useLiveRefresh } from "../hooks/useLiveRefresh";
import { Calculator, ChartNoAxesCombined, CirclePlus, Download, History, Save } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  listBusinessCalculations,
  listBusinessTargets,
  saveBusinessCalculation,
  saveBusinessTarget
} from "../services/financialService";
import { useT } from "../i18n/language";
import type { StringKey, Translator } from "../i18n/strings";
import { isSupabaseUuid } from "../services/catalogService";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import type { BusinessCalculation, BusinessTarget, BusinessTargetType } from "../types/pos";
import { formatDateTime, formatMoney, yangonBusinessDate } from "../utils/currency";

type ToolTab = "calculator" | "targets" | "history";
type CalculationType = "margin_markup" | "break_even" | "target_sales";

function monthBounds(date: string) {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  return {
    start: `${date.slice(0, 7)}-01`,
    end: `${date.slice(0, 7)}-${String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, "0")}`
  };
}

function addDays(date: string, count: number) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + count);
  return value.toISOString().slice(0, 10);
}

function csvSafe(value: string | number) {
  const stringValue = typeof value === "string" && /^\s*[=+\-@\t\r|]/.test(value) ? `'${value}` : String(value);
  return /[",\n]/.test(stringValue) ? `"${stringValue.replace(/"/g, '""')}"` : stringValue;
}

function exportHistory(calculations: BusinessCalculation[], targets: BusinessTarget[]) {
  const rows: Array<Array<string | number>> = [
    ["NexaMint POS Business Tools"],
    [],
    ["Calculations"],
    ["Name", "Type", "Inputs", "Results", "Created at"]
  ];
  calculations.forEach((item) => rows.push([
    item.calculationName, item.calculationType, JSON.stringify(item.inputs), JSON.stringify(item.results), item.createdAt
  ]));
  rows.push([], ["Targets"], ["Type", "Target", "Achieved", "Progress %", "Period", "Branch"]);
  targets.forEach((target) => rows.push([
    target.targetType, target.targetAmount, target.achievedAmount ?? 0, target.progressPercent ?? 0,
    `${target.periodStart} to ${target.periodEnd}`, target.branchName ?? "All branches"
  ]));
  const blob = new Blob([`\uFEFF${rows.map((row) => row.map(csvSafe).join(",")).join("\r\n")}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `nexamint-business-tools-${yangonBusinessDate()}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
}

const resultLabelKeys: Record<string, StringKey> = {
  grossProfitPerUnit: "tools.resultGrossProfitPerUnit",
  grossMarginPercent: "tools.resultGrossMarginPercent",
  markupPercent: "tools.resultMarkupPercent",
  priceAtThirtyPercentMargin: "tools.resultPriceAtThirtyPercentMargin",
  contributionPerUnit: "tools.resultContributionPerUnit",
  breakEvenUnits: "tools.resultBreakEvenUnits",
  breakEvenSales: "tools.resultBreakEvenSales",
  requiredRevenue: "tools.resultRequiredRevenue",
  estimatedUnits: "tools.resultEstimatedUnits"
};

function resultLabel(key: string, t: Translator) {
  const labelKey = resultLabelKeys[key];
  return labelKey ? t(labelKey) : key.replace(/([A-Z])/g, " $1").replace(/Percent$/, " (%)");
}

function calculationTypeLabel(type: string, t: Translator) {
  const labels: Record<string, StringKey> = {
    margin_markup: "tools.calcTypeMargin",
    break_even: "tools.calcTypeBreakEven",
    target_sales: "tools.calcTypeTargetSales"
  };
  const labelKey = labels[type];
  return labelKey ? t(labelKey) : type.replace(/_/g, " ");
}

function targetTypeLabel(type: BusinessTargetType, t: Translator) {
  const labels: Record<BusinessTargetType, StringKey> = {
    daily_sales: "tools.targetDailySales",
    weekly_sales: "tools.targetWeeklySales",
    monthly_revenue: "tools.targetMonthlyRevenue",
    monthly_gross_profit: "tools.targetMonthlyGrossProfit",
    monthly_net_profit: "tools.targetMonthlyNetProfit"
  };
  return t(labels[type]);
}

export function BusinessToolsPanel() {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  // Select the raw array (stable reference) and filter in useMemo.
  // Filtering inside the Zustand selector returns a new array on every
  // snapshot check, which makes React loop until it white-screens.
  const allBranches = usePOSStore((state) => state.branches);
  const branches = useMemo(() => allBranches.filter((branch) => branch.isActive), [allBranches]);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const storeId = clients.find((client) => client.id === activeClientId)?.storeId ?? activeClientId;
  const configured = isSupabaseConfigured && isSupabaseUuid(storeId);
  const [tab, setTab] = useState<ToolTab>("calculator");
  const [calculationType, setCalculationType] = useState<CalculationType>("margin_markup");
  const [calculationName, setCalculationName] = useState("");
  const [values, setValues] = useState({ cost: "", price: "", fixed: "", variable: "", targetProfit: "" });
  const [calculations, setCalculations] = useState<BusinessCalculation[]>([]);
  const [targets, setTargets] = useState<BusinessTarget[]>([]);
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [targetForm, setTargetForm] = useState({
    branchId: activeBranchId || "shared",
    type: "monthly_revenue" as BusinessTargetType,
    amount: "",
    start: monthBounds(yangonBusinessDate()).start
  });
  const input = useMemo(() => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Number(value)])) as Record<keyof typeof values, number>, [values]);
  const calculation = useMemo<{ valid: boolean; results: Record<string, number> }>(() => {
    if (calculationType === "margin_markup") {
      const gross = input.price - input.cost;
      const results: Record<string, number> = {
        grossProfitPerUnit: gross,
        grossMarginPercent: input.price > 0 ? (gross / input.price) * 100 : 0,
        markupPercent: input.cost > 0 ? (gross / input.cost) * 100 : 0,
        priceAtThirtyPercentMargin: input.cost / 0.7
      };
      return {
        valid: input.cost >= 0 && input.price > 0 && gross >= 0,
        results
      };
    }
    if (calculationType === "break_even") {
      const contribution = input.price - input.variable;
      const units = contribution > 0 ? Math.ceil(input.fixed / contribution) : 0;
      const results: Record<string, number> = {
        contributionPerUnit: contribution,
        breakEvenUnits: units,
        breakEvenSales: units * input.price
      };
      return { valid: input.fixed >= 0 && input.price > 0 && input.variable >= 0 && contribution > 0, results };
    }
    const margin = input.price > 0 ? (input.price - input.variable) / input.price : 0;
    const revenue = margin > 0 ? (input.fixed + input.targetProfit) / margin : 0;
    const results: Record<string, number> = {
      grossMarginPercent: margin * 100,
      requiredRevenue: revenue,
      estimatedUnits: input.price > 0 ? Math.ceil(revenue / input.price) : 0
    };
    return { valid: input.fixed >= 0 && input.targetProfit >= 0 && input.price > input.variable && input.variable >= 0, results };
  }, [calculationType, input]);

  const refresh = useCallback(async () => {
    if (!configured) return;
    const [calculationResult, targetResult] = await Promise.all([
      listBusinessCalculations(storeId),
      listBusinessTargets(storeId)
    ]);
    if (calculationResult.data) setCalculations(calculationResult.data);
    if (targetResult.data) setTargets(targetResult.data);
    const error = calculationResult.error ?? calculationResult.skippedReason ?? targetResult.error ?? targetResult.skippedReason;
    if (error) setNotice(error);
  }, [configured, storeId]);

    // Cross-device: pick up other devices' changes without manual refresh.
  useLiveRefresh(refresh, { intervalMs: 30000, runImmediately: false });

  useEffect(() => { void refresh(); }, [refresh]);

  const saveCalculation = async () => {
    if (!calculation.valid) {
      setNotice(t("tools.invalidInputs"));
      return;
    }
    const name = calculationName.trim() || calculationTypeLabel(calculationType, t);
    setSaving(true);
    setNotice("");
    try {
      const result = await saveBusinessCalculation(storeId, {
        calculationType,
        calculationName: name,
        inputs: Object.fromEntries(Object.entries(values).filter(([, value]) => value !== "").map(([key, value]) => [key, Number(value)])),
        results: calculation.results,
        notes: undefined
      });
      if (result.error || result.skippedReason) {
        setNotice(result.error ?? result.skippedReason ?? t("tools.calculationSaveFailed"));
        return;
      }
      setNotice(t("tools.calculationSaved"));
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const submitTarget = async () => {
    const targetAmount = Number(targetForm.amount);
    if (!Number.isFinite(targetAmount) || targetAmount <= 0) {
      setNotice(t("tools.targetAmountInvalid"));
      return;
    }
    const end = targetForm.type === "daily_sales"
      ? targetForm.start
      : targetForm.type === "weekly_sales"
        ? addDays(targetForm.start, 6)
        : monthBounds(targetForm.start).end;
    const start = targetForm.type.startsWith("monthly_") ? monthBounds(targetForm.start).start : targetForm.start;
    setSaving(true);
    setNotice("");
    try {
      const result = await saveBusinessTarget(storeId, {
        branchId: targetForm.branchId === "shared" ? undefined : targetForm.branchId,
        targetType: targetForm.type,
        targetAmount,
        periodStart: start,
        periodEnd: end
      });
      if (result.error || result.skippedReason) {
        setNotice(result.error ?? result.skippedReason ?? t("tools.targetSaveFailed"));
        return;
      }
      setNotice(t("tools.targetSaved"));
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const currency = calculations[0]?.currency ?? targets[0]?.currency ?? "MMK";
  const targetName = (type: BusinessTargetType) => targetTypeLabel(type, t);

  return <section className="business-tools-workspace">
    <div className="financial-toolbar">
      <div className="financial-tabs" role="tablist" aria-label={t("nav.businessTools")}>
        {([
          ["calculator", "app.calculator", Calculator],
          ["targets", "tools.targets", ChartNoAxesCombined],
          ["history", "orders.history", History]
        ] as const).map(([id, labelKey, Icon]) => <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}><Icon size={17} />{t(labelKey)}</button>)}
      </div>
      <button type="button" className="secondary-action" onClick={() => exportHistory(calculations, targets)}><Download size={17} />{t("tools.exportHistory")}</button>
    </div>
    {notice && <p className="financial-notice" role="status">{notice}</p>}
    {!configured && <p className="financial-warning">{t("tools.notConfigured")}</p>}

    {tab === "calculator" && <div className="business-tool-grid">
      <section className="financial-section">
        <h2><Calculator size={19} />{t("tools.businessCalculator")}</h2>
        <label className="business-field"><span>{t("tools.calculationType")}</span><select value={calculationType} onChange={(event) => setCalculationType(event.target.value as CalculationType)}>
          <option value="margin_markup">{t("tools.typeMarginMarkup")}</option><option value="break_even">{t("tools.typeBreakEven")}</option><option value="target_sales">{t("tools.typeTargetSales")}</option>
        </select></label>
        {calculationType === "margin_markup" ? <div className="financial-form-grid">
          <label><span>{t("owner.unitCost")}</span><input type="number" min="0" value={values.cost} onChange={(event) => setValues({ ...values, cost: event.target.value })} /></label>
          <label><span>{t("owner.sellingPrice")}</span><input type="number" min="0" value={values.price} onChange={(event) => setValues({ ...values, price: event.target.value })} /></label>
        </div> : <div className="financial-form-grid">
          <label><span>{t("tools.monthlyFixedCosts")}</span><input type="number" min="0" value={values.fixed} onChange={(event) => setValues({ ...values, fixed: event.target.value })} /></label>
          <label><span>{t("tools.sellingPricePerUnit")}</span><input type="number" min="0" value={values.price} onChange={(event) => setValues({ ...values, price: event.target.value })} /></label>
          <label><span>{t("tools.variableCostPerUnit")}</span><input type="number" min="0" value={values.variable} onChange={(event) => setValues({ ...values, variable: event.target.value })} /></label>
          {calculationType === "target_sales" && <label><span>{t("tools.targetProfit")}</span><input type="number" min="0" value={values.targetProfit} onChange={(event) => setValues({ ...values, targetProfit: event.target.value })} /></label>}
        </div>}
        <label className="business-field"><span>{t("tools.nameForHistory")}</span><input value={calculationName} onChange={(event) => setCalculationName(event.target.value)} placeholder={t("common.optional")} /></label>
        <button type="button" className="admin-primary" onClick={() => void saveCalculation()} disabled={saving || !configured || !calculation.valid}><Save size={17} />{t("tools.saveCalculation")}</button>
      </section>
      <section className="financial-section business-calculation-result">
        <h2>{t("tools.result")}</h2>
        {!calculation.valid ? <p>{t("tools.enterValidValues")}</p> : Object.entries(calculation.results).map(([key, result]) => <div key={key}><span>{resultLabel(key, t)}</span><strong>{key.toLowerCase().includes("percent") ? `${Number(result).toFixed(1)}%` : key.toLowerCase().includes("units") ? t("tools.unitsValue", { count: result }) : formatMoney(Number(result), currency)}</strong></div>)}
        <small>{t("tools.estimateNote")}</small>
      </section>
    </div>}

    {tab === "targets" && <div className="business-tool-grid">
      <section className="financial-section">
        <h2><CirclePlus size={19} />{t("tools.setTarget")}</h2>
        <div className="financial-form-grid">
          <label><span>{t("tools.targetMetric")}</span><select value={targetForm.type} onChange={(event) => setTargetForm({ ...targetForm, type: event.target.value as BusinessTargetType })}>
            <option value="daily_sales">{t("tools.targetDailySales")}</option><option value="weekly_sales">{t("tools.targetWeeklySales")}</option><option value="monthly_revenue">{t("tools.targetMonthlyRevenue")}</option><option value="monthly_gross_profit">{t("tools.targetMonthlyGrossProfit")}</option><option value="monthly_net_profit">{t("tools.targetMonthlyNetProfit")}</option>
          </select></label>
          <label><span>{t("tools.targetAmount")}</span><input type="number" min="0" value={targetForm.amount} onChange={(event) => setTargetForm({ ...targetForm, amount: event.target.value })} /></label>
          <label><span>{t("tools.periodStartDate")}</span><input type="date" value={targetForm.start} onChange={(event) => setTargetForm({ ...targetForm, start: event.target.value })} /></label>
          <label><span>{t("owner.branch")}</span><select value={targetForm.branchId} onChange={(event) => setTargetForm({ ...targetForm, branchId: event.target.value })}><option value="shared">{t("pay.allBranches")}</option>{branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}</select></label>
        </div>
        <p className="settings-help">{t("tools.targetPeriodNote")}</p>
        <button type="button" className="admin-primary" onClick={() => void submitTarget()} disabled={saving || !configured}><Save size={17} />{t("tools.saveTarget")}</button>
      </section>
      <section className="financial-section">
        <h2><ChartNoAxesCombined size={19} />{t("tools.progress")}</h2>
        <TargetList targets={targets} targetName={targetName} />
      </section>
    </div>}

    {tab === "history" && <section className="financial-section">
      <h2><History size={19} />{t("tools.savedCalculations")}</h2>
      {calculations.length ? <div className="business-history-list">{calculations.map((item) => <article key={item.id}>
        <div><strong>{item.calculationName}</strong><small>{calculationTypeLabel(item.calculationType, t)} · {formatDateTime(item.createdAt)}</small></div>
        <span>{Object.entries(item.results).map(([key, value]) => `${resultLabel(key, t)}: ${typeof value === "number" && !key.toLowerCase().includes("percent") ? formatMoney(value, item.currency) : key.toLowerCase().includes("percent") ? `${Number(value).toFixed(1)}%` : String(value)}`).join(" · ")}</span>
      </article>)}</div> : <p className="financial-empty">{t("tools.noCalculations")}</p>}
      <h2><ChartNoAxesCombined size={19} />{t("tools.recentTargets")}</h2>
      <TargetList targets={targets.slice(0, 8)} targetName={targetName} />
    </section>}
  </section>;
}

function TargetList({ targets, targetName }: { targets: BusinessTarget[]; targetName: (type: BusinessTargetType) => string }) {
  const t = useT();
  return <div className="business-target-list">{targets.length ? targets.map((target) => <article key={target.id}>
    <div><strong>{targetName(target.targetType)}</strong><small>{target.branchName ?? t("pay.allBranches")} · {t("fin.dateRange", { start: target.periodStart, end: target.periodEnd })}</small></div>
    <div className="business-target-values"><span>{formatMoney(target.achievedAmount ?? 0, target.currency)} / {formatMoney(target.targetAmount, target.currency)}</span><strong>{Math.round(target.progressPercent ?? 0)}%</strong></div>
    <progress max="100" value={Math.min(100, Math.max(0, target.progressPercent ?? 0))} aria-label={t("tools.targetProgress", { name: targetName(target.targetType) })} />
  </article>) : <p className="financial-empty">{t("tools.noTargets")}</p>}</div>;
}

