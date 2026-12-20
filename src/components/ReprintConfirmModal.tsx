import { useEffect } from "react";
import { Printer, X } from "lucide-react";
import { useT } from "../i18n/language";
import { formatMoney } from "../utils/currency";

interface ReprintConfirmModalProps {
  receiptNumber: string;
  total: number;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Reprinting opens the browser print view immediately, so an accidental
 * tap on the reprint pill used to print by itself. This confirmation is
 * the gate: nothing prints until the cashier explicitly confirms here.
 */
export function ReprintConfirmModal({ receiptNumber, total, onCancel, onConfirm }: ReprintConfirmModalProps) {
  const t = useT();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <section
        className="reprint-confirm-modal"
        role="alertdialog"
        aria-modal="true"
        aria-label={t("cart.reprintConfirmTitle")}
        onClick={(event) => event.stopPropagation()}
      >
        <header>
          <div>
            <strong>{t("cart.reprintConfirmTitle")}</strong>
            <span>{t("cart.reprintConfirmBody")}</span>
          </div>
          <button type="button" onClick={onCancel} title={`${t("common.cancel")} (Esc)`} aria-label={t("common.cancel")}>
            <X size={18} />
          </button>
        </header>
        <dl className="reprint-confirm-details">
          <div>
            <dt>{t("cart.reprintReceipt")}</dt>
            <dd>{receiptNumber}</dd>
          </div>
          <div>
            <dt>{t("cart.total")}</dt>
            <dd>{formatMoney(total)}</dd>
          </div>
        </dl>
        <footer>
          <button type="button" className="reprint-confirm-cancel" onClick={onCancel} autoFocus>
            {t("common.cancel")}
          </button>
          <button type="button" className="reprint-confirm-action" onClick={onConfirm}>
            <Printer size={17} />
            <span>{t("sync.reprint")}</span>
          </button>
        </footer>
      </section>
    </div>
  );
}
