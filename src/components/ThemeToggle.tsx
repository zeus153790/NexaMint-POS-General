import { useState } from "react";
import { LayoutGrid, Sparkles } from "lucide-react";
import { useT } from "../i18n/language";
import { loadTheme, saveTheme, type PosTheme } from "../utils/theme";

/**
 * Glass / Classic switch, persisted per device. Classic is the escape
 * hatch for low-end Android tablets where blur is expensive and for
 * shops that prefer the solid look.
 */
export function ThemeToggle() {
  const t = useT();
  const [theme, setTheme] = useState<PosTheme>(() => loadTheme());

  const choose = (next: PosTheme) => {
    setTheme(next);
    saveTheme(next);
  };

  return (
    <div className="theme-toggle" role="group" aria-label={t("theme.label")}>
      <button
        type="button"
        className={theme === "glass" ? "active" : ""}
        aria-pressed={theme === "glass"}
        title={t("theme.glass")}
        onClick={() => choose("glass")}
      >
        <Sparkles size={16} />
        <span>{t("theme.glass")}</span>
      </button>
      <button
        type="button"
        className={theme === "classic" ? "active" : ""}
        aria-pressed={theme === "classic"}
        title={t("theme.classic")}
        onClick={() => choose("classic")}
      >
        <LayoutGrid size={16} />
        <span>{t("theme.classic")}</span>
      </button>
    </div>
  );
}
