import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { CheckCircle2, Undo2, X } from "lucide-react";
import { formatMoney } from "../utils/currency";

/* Batch 1 POS core motion — lightweight, no library bundle.
   Calm springs via CSS, transform/opacity only, reduced-motion safe. */

export function RollingMoney({ value, className = "" }: { value: number; className?: string }) {
  const text = formatMoney(value);
  return (
    <span className={`rolling-money ${className}`} aria-label={text}>
      <span aria-hidden="true" className="rolling-money-inner">
        {text.split("").map((ch, i) =>
          /\d/.test(ch) ? (
            <span key={`${i}-${text.length}`} className="rolling-digit">
              <span className="rolling-digit-col" style={{ transform: `translateY(-${Number(ch)}em)` }}>
                {"0123456789".split("").map((d) => <span key={d}>{d}</span>)}
              </span>
            </span>
          ) : (
            <span key={i} className="rolling-static">{ch}</span>
          )
        )}
      </span>
    </span>
  );
}

export function SuccessCheck({ label }: { label: string }) {
  return (
    <div className="success-check" role="status" aria-label={label}>
      <svg viewBox="0 0 52 52" aria-hidden="true">
        <circle className="success-ring" cx="26" cy="26" r="24" fill="none" />
        <path className="success-tick" fill="none" d="M14 27l8 8 16-17" />
      </svg>
      <strong>{label}</strong>
    </div>
  );
}

interface HoldProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  onHoldComplete: () => void;
  holdMs?: number;
  children: ReactNode;
}
/** Hold-to-confirm: fill drains back if released early. Keyboard: hold Enter/Space. */
export function HoldConfirmButton({ onHoldComplete, holdMs = 900, children, className = "", ...rest }: HoldProps) {
  const [progress, setProgress] = useState(0);
  const raf = useRef(0); const start = useRef(0); const done = useRef(false);
  const cancel = () => { cancelAnimationFrame(raf.current); if (!done.current) setProgress(0); };
  const begin = () => {
    if (rest.disabled || done.current) return;
    start.current = performance.now();
    const tick = (now: number) => {
      const p = Math.min(1, (now - start.current) / holdMs);
      setProgress(p);
      if (p >= 1) { done.current = true; onHoldComplete(); setTimeout(() => { done.current = false; setProgress(0); }, 300); return; }
      raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
  };
  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  return (
    <button {...rest} type="button" className={`hold-confirm ${className}`}
      onPointerDown={begin} onPointerUp={cancel} onPointerLeave={cancel} onPointerCancel={cancel}
      onKeyDown={(e) => { if ((e.key === "Enter" || e.key === " ") && !e.repeat) { e.preventDefault(); begin(); } }}
      onKeyUp={(e) => { if (e.key === "Enter" || e.key === " ") cancel(); }}
      onClick={(e) => e.preventDefault()}>
      <span className="hold-fill" style={{ transform: `scaleX(${progress})` }} aria-hidden="true" />
      <span className="hold-label">{children}</span>
    </button>
  );
}

/** Button-to-progress: busy state fills bar inside button, label stays readable. */
export function ProgressButton({ busy, children, className = "", ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean }) {
  return (
    <button {...rest} type="button" className={`progress-button ${busy ? "is-busy" : ""} ${className}`} aria-busy={busy || undefined}>
      <span className="progress-fill" aria-hidden="true" />
      <span className="progress-label">{children}</span>
    </button>
  );
}

export interface ToastItem { id: number; message: string; actionLabel?: string; onAction?: () => void; }
export function ToastStack({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: number) => void }) {
  if (!toasts.length) return null;
  return (
    <div className="toast-stack" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className="toast toast-stacked" role="status">
          <CheckCircle2 size={18} aria-hidden="true" />
          <span>{toast.message}</span>
          {toast.actionLabel && toast.onAction && (
            <button type="button" className="toast-undo" onClick={() => { toast.onAction?.(); onDismiss(toast.id); }}>
              <Undo2 size={15} /> {toast.actionLabel}
            </button>
          )}
          <button type="button" className="toast-close" aria-label="Dismiss" onClick={() => onDismiss(toast.id)}><X size={15} /></button>
        </div>
      ))}
    </div>
  );
}
