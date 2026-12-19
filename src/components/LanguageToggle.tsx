import { useLanguageStore, useT } from "../i18n/language";
import type { Language } from "../i18n/strings";

const options: Array<{ id: Language; label: string }> = [
  { id: "my", label: "မြန်မာ" },
  { id: "en", label: "EN" }
];

/**
 * Always-visible မြန်မာ | EN switch. Each option is labelled in its own
 * language so a cashier can find their way back from either setting.
 */
export function LanguageToggle({ className = "" }: { className?: string }) {
  const language = useLanguageStore((state) => state.language);
  const setLanguage = useLanguageStore((state) => state.setLanguage);
  const t = useT();

  return (
    <div className={`language-toggle ${className}`} role="group" aria-label={t("common.language")}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          lang={option.id}
          className={language === option.id ? "active" : ""}
          aria-pressed={language === option.id}
          onClick={() => setLanguage(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
