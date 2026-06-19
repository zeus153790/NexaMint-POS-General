import { Check, SlidersHorizontal } from "lucide-react";
import { CounterManager } from "./CounterManager";
import { shopPresets } from "../data/presets";
import { POS_MODULES, type PosModule } from "../types/pos";
import { usePOSStore } from "../stores/posStore";

const moduleNames: Record<PosModule, string> = {
  manual_sales: "Manual item entry",
  camera_scan: "Phone camera scan",
  hardware_scan: "USB / Bluetooth scanner",
  companion_scanner: "Phone companion scanner",
  variants: "Size / color / model variants",
  batch_expiry: "Batch and expiry tracking",
  serial_warranty: "Serial and warranty tracking",
  counters: "Counters / departments",
  loyalty: "Customer loyalty",
  suppliers: "Supplier management",
  promotions: "Promotions",
  reports: "Reports",
  multi_branch: "Multi-branch",
  browser_print: "Browser receipt print",
  escpos_print: "ESC/POS thermal print"
};

export function SettingsPanel() {
  const selectedPresetId = usePOSStore((state) => state.selectedPresetId);
  const setPreset = usePOSStore((state) => state.setPreset);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const toggleModule = usePOSStore((state) => state.toggleModule);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const selectedPreset = shopPresets.find((preset) => preset.id === selectedPresetId);
  const canManageModules = sessionRole === "super_admin";

  return (
    <section className="settings-grid">
      <article className="settings-panel">
        <header>
          <SlidersHorizontal size={20} />
          <strong>Shop preset</strong>
        </header>
        <div className="preset-cards">
          {(canManageModules ? shopPresets : selectedPreset ? [selectedPreset] : []).map((preset) => (
            <button
              key={preset.id}
              className={selectedPresetId === preset.id ? "active" : ""}
              type="button"
              onClick={() => {
                if (canManageModules) {
                  setPreset(preset.id);
                }
              }}
              disabled={!canManageModules}
            >
              <span>{preset.name}</span>
              <small>{preset.description}</small>
            </button>
          ))}
        </div>
      </article>

      <article className="settings-panel">
        <header>
          <Check size={20} />
          <strong>Enabled modules</strong>
        </header>
        <div className="module-toggle-grid">
          {POS_MODULES.map((module) => (
            <label key={module} className="module-toggle">
              <input
                type="checkbox"
                checked={enabledModules.includes(module)}
                onChange={() => {
                  if (canManageModules) {
                    toggleModule(module);
                  }
                }}
                disabled={!canManageModules}
              />
              <span>{moduleNames[module]}</span>
            </label>
          ))}
        </div>
      </article>

      <CounterManager />
    </section>
  );
}
