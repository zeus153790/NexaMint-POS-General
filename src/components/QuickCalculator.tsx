import { Calculator, Delete, X } from "lucide-react";
import { useEffect, useState } from "react";
import { formatMoney } from "../utils/currency";
import { useT } from "../i18n/language";

type Operation = "+" | "−" | "×" | "÷";

interface QuickCalculatorProps {
  open: boolean;
  onClose: () => void;
}

function applyOperation(left: number, right: number, operation: Operation) {
  if (operation === "+") return left + right;
  if (operation === "−") return left - right;
  if (operation === "×") return left * right;
  return right === 0 ? Number.NaN : left / right;
}

export function QuickCalculator({ open, onClose }: QuickCalculatorProps) {
  const t = useT();
  const [display, setDisplay] = useState("0");
  const [accumulator, setAccumulator] = useState<number | null>(null);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [replaceDisplay, setReplaceDisplay] = useState(false);
  const [expression, setExpression] = useState("");

  const reset = () => {
    setDisplay("0");
    setAccumulator(null);
    setOperation(null);
    setReplaceDisplay(false);
    setExpression("");
  };

  const enterDigit = (digit: string) => {
    if (replaceDisplay || display === "Error") {
      setDisplay(digit);
      setReplaceDisplay(false);
      return;
    }
    setDisplay((current) => current === "0" ? digit : current.length < 15 ? current + digit : current);
  };

  const enterDecimal = () => {
    if (replaceDisplay || display === "Error") {
      setDisplay("0.");
      setReplaceDisplay(false);
    } else if (!display.includes(".")) {
      setDisplay((current) => `${current}.`);
    }
  };

  const chooseOperation = (nextOperation: Operation) => {
    const current = Number(display);
    if (!Number.isFinite(current)) {
      reset();
      return;
    }
    if (operation && accumulator !== null && !replaceDisplay) {
      const result = applyOperation(accumulator, current, operation);
      if (!Number.isFinite(result)) {
        setDisplay("Error");
        setAccumulator(null);
        setOperation(null);
        setExpression("");
        setReplaceDisplay(true);
        return;
      }
      setAccumulator(result);
      setDisplay(String(Number(result.toPrecision(12))));
      setExpression(`${formatMoney(result)} ${nextOperation}`);
    } else {
      setAccumulator(current);
      setExpression(`${formatMoney(current)} ${nextOperation}`);
    }
    setOperation(nextOperation);
    setReplaceDisplay(true);
  };

  const equals = () => {
    if (operation === null || accumulator === null) return;
    const result = applyOperation(accumulator, Number(display), operation);
    if (!Number.isFinite(result)) {
      setDisplay("Error");
      setExpression(t("calc.divideByZero"));
    } else {
      setDisplay(String(Number(result.toPrecision(12))));
      setExpression(`${formatMoney(accumulator)} ${operation} ${formatMoney(Number(display))} =`);
    }
    setAccumulator(null);
    setOperation(null);
    setReplaceDisplay(true);
  };

  const backspace = () => {
    if (replaceDisplay || display === "Error") {
      setDisplay("0");
      setReplaceDisplay(false);
    } else {
      setDisplay((current) => current.length > 1 ? current.slice(0, -1) : "0");
    }
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      else if (/^[0-9]$/.test(event.key)) enterDigit(event.key);
      else if (event.key === ".") enterDecimal();
      else if (event.key === "Backspace") backspace();
      else if (event.key === "Enter" || event.key === "=") equals();
      else if (["+", "-", "*", "/"].includes(event.key)) {
        chooseOperation(({ "-": "−", "*": "×", "/": "÷", "+": "+" } as Record<string, Operation>)[event.key]);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  if (!open) return null;

  const buttons = [
    { label: "AC", action: reset, kind: "utility" },
    { label: "⌫", action: backspace, kind: "utility" },
    { label: "÷", action: () => chooseOperation("÷"), kind: "operator" },
    { label: "×", action: () => chooseOperation("×"), kind: "operator" },
    ...["7", "8", "9"].map((digit) => ({ label: digit, action: () => enterDigit(digit), kind: "number" })),
    { label: "−", action: () => chooseOperation("−"), kind: "operator" },
    ...["4", "5", "6"].map((digit) => ({ label: digit, action: () => enterDigit(digit), kind: "number" })),
    { label: "+", action: () => chooseOperation("+"), kind: "operator" },
    ...["1", "2", "3"].map((digit) => ({ label: digit, action: () => enterDigit(digit), kind: "number" })),
    { label: "=", action: equals, kind: "equals" },
    { label: "±", action: () => setDisplay((current) => current === "0" || current === "Error" ? "0" : String(-Number(current))), kind: "number" },
    { label: "0", action: () => enterDigit("0"), kind: "number" },
    { label: ".", action: enterDecimal, kind: "number" }
  ];

  return (
    <div className="modal-backdrop calculator-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="quick-calculator" role="dialog" aria-modal="true" aria-label={t("calc.title")}>
        <header>
          <div><Calculator size={19} /><strong>{t("calc.title")}</strong></div>
          <button type="button" className="icon-button" onClick={onClose} aria-label={t("common.close")}><X size={18} /></button>
        </header>
        <div className="calculator-display" aria-live="polite">
          <span>{expression || t("calc.ready")}</span>
          <strong>{display === "Error" ? t("calc.error") : display}</strong>
          {display !== "Error" && <small>{formatMoney(Number(display) || 0)}</small>}
        </div>
        <div className="calculator-keypad">
          {buttons.map((button) => (
            <button key={button.label} type="button" className={`calculator-key ${button.kind}`} onClick={button.action}>
              {button.label === "⌫" ? <Delete size={19} /> : button.label === "AC" ? <><Delete size={15} /> AC</> : button.label}
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}
