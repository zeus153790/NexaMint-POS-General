import { useT } from "../i18n/language";
import {
  CAMERA_SCAN_COOLDOWN_OPTIONS_MS,
  type CameraScanCooldownMs
} from "../utils/scanCooldown";

interface ScanCooldownSettingProps {
  value: CameraScanCooldownMs;
  onChange: (cooldownMs: CameraScanCooldownMs) => void;
  /** Compact layout for inside the scanner modal; full help text in Settings. */
  compact?: boolean;
  /** Settings card already renders the title/help in its header. */
  hideLabel?: boolean;
}

/**
 * Per-device same-item scan wait (Off / 0.8s / 1.2s / 2s). Shared by the
 * camera scanner modal, where the cashier feels the behaviour, and the
 * Settings panel. The caller persists the choice on this device only.
 */
export function ScanCooldownSetting({ value, onChange, compact = false, hideLabel = false }: ScanCooldownSettingProps) {
  const t = useT();

  return (
    <div className={`scan-cooldown-setting ${compact ? "scan-cooldown-setting-compact" : ""}`}>
      {!hideLabel && <span className="scan-cooldown-label">{t("scanner.cooldownTitle")}</span>}
      <div className="scan-cooldown-options" role="group" aria-label={t("scanner.cooldownTitle")}>
        {CAMERA_SCAN_COOLDOWN_OPTIONS_MS.map((option) => (
          <button
            key={option}
            type="button"
            className={option === value ? "scan-cooldown-option-active" : ""}
            aria-pressed={option === value}
            onClick={() => onChange(option)}
          >
            {option === 0
              ? t("scanner.cooldownOff")
              : t("scanner.cooldownSeconds", { seconds: String(option / 1000) })}
          </button>
        ))}
      </div>
      {!compact && !hideLabel && <p className="settings-help">{t("scanner.cooldownHelp")}</p>}
    </div>
  );
}
