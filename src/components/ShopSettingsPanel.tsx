import { ReceiptText, Save, ScanLine, Settings2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../i18n/language";
import {
  getCameraScanCooldownMs,
  saveCameraScanCooldownMs,
  type CameraScanCooldownMs
} from "../utils/scanCooldown";
import { ScanCooldownSetting } from "./ScanCooldownSetting";
import { isSupabaseUuid } from "../services/catalogService";
import { updateStoreCheckoutSettings } from "../services/storeSettingsService";
import { isSupabaseConfigured } from "../services/supabase";
import { usePOSStore } from "../stores/posStore";
import { CounterManager } from "./CounterManager";
import { CustomerManager } from "./CustomerManager";
import { ExpenseManager } from "./ExpenseManager";
import { PaymentOperationsPanel } from "./PaymentOperationsPanel";
import { SupplierManager } from "./SupplierManager";

function parsePercent(value: string) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function ShopSettingsPanel() {
  const t = useT();
  const [scanCooldownMs, setScanCooldownMs] = useState<CameraScanCooldownMs>(() =>
    getCameraScanCooldownMs()
  );
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const taxRate = usePOSStore((state) => state.taxRate);
  const setTaxRate = usePOSStore((state) => state.setTaxRate);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const [taxPercent, setTaxPercent] = useState(String(taxRate * 100));
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const activeClient = useMemo(
    () => clients.find((client) => client.id === activeClientId),
    [activeClientId, clients]
  );
  const storeId = activeClient?.storeId;
  const remoteStore = isSupabaseConfigured && isSupabaseUuid(storeId);

  useEffect(() => {
    setTaxPercent(String(Math.round(taxRate * 10000) / 100));
  }, [taxRate]);

  const saveTaxRate = async () => {
    const percent = parsePercent(taxPercent);
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      setNote("Enter a tax rate between 0 and 100.");
      return;
    }

    const nextTaxRate = percent / 100;
    if (!remoteStore || !storeId) {
      setTaxRate(nextTaxRate);
      setNote("Saved for this local demo only. Connect Supabase before using this checkout setting in a live shop.");
      return;
    }

    setSaving(true);
    setNote("");
    try {
      const result = await updateStoreCheckoutSettings(storeId, nextTaxRate);
      if (result.error || !result.settings) {
        setNote(result.error ?? "Could not save the checkout tax setting.");
        return;
      }
      setTaxRate(result.settings.taxRate);
      setNote("Checkout tax saved. New sales are verified against this rate by Supabase.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="shop-settings-grid">
      <article className="shop-settings-card checkout-settings-card">
        <header>
          <Settings2 size={20} />
          <div>
            <strong>Checkout tax</strong>
            <span>Applied to every new sale for this shop after discounts.</span>
          </div>
        </header>

        <label className="tax-rate-field">
          <span>Tax rate</span>
          <div>
            <input
              type="number"
              inputMode="decimal"
              min="0"
              max="100"
              step="0.01"
              value={taxPercent}
              onChange={(event) => setTaxPercent(event.target.value)}
              aria-describedby="tax-rate-help"
            />
            <b>%</b>
          </div>
        </label>
        <p id="tax-rate-help" className="settings-help">
          {remoteStore
            ? "Supabase owns this value and rejects checkout totals that do not match it."
            : "This workspace is running without a connected Supabase shop."}
        </p>
        <button className="admin-primary shop-settings-save" type="button" onClick={() => void saveTaxRate()} disabled={saving}>
          <Save size={18} />
          {saving ? "Saving tax..." : "Save checkout tax"}
        </button>
        {note && <p className="admin-provision-note">{note}</p>}
      </article>

      <article className="shop-settings-card receipt-settings-card">
        <header>
          <ReceiptText size={20} />
          <div>
            <strong>Receipt behavior</strong>
            <span>Printer and paper choices stay device-specific so terminals can share one shop safely.</span>
          </div>
        </header>
        <p className="settings-help">
          Cashiers choose the configured browser or supported thermal-printer path at payment. Receipt settings never
          change another shop's checkout configuration.
        </p>
      </article>

      <article className="shop-settings-card scan-cooldown-settings-card">
        <header>
          <ScanLine size={20} />
          <div>
            <strong>{t("scanner.cooldownTitle")}</strong>
            <span>{t("scanner.cooldownHelp")}</span>
          </div>
        </header>
        <ScanCooldownSetting
          hideLabel
          value={scanCooldownMs}
          onChange={(next) => {
            setScanCooldownMs(next);
            saveCameraScanCooldownMs(next);
          }}
        />
      </article>

      {enabledModules.includes("customers") && <CustomerManager />}
      <SupplierManager />
      <PaymentOperationsPanel />
      {/* Legacy ledger stays visible even with Finances on: its entries count
          in both Reports net profit and Finances P&L (U1 unify). */}
      <p className="settings-help">{t("settings.legacyExpenseNote")}</p>
      <ExpenseManager />
      <CounterManager />
    </section>
  );
}
