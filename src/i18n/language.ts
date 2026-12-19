import { useMemo } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { createTranslator, type Language, type Translator } from "./strings";

export type { Language, Translator };

export const LANGUAGE_STORAGE_KEY = "nexamint-pos-language";

/**
 * Cashiers are the primary users of this terminal and most market-shop
 * cashiers read Burmese first, so a fresh terminal starts in Burmese.
 * The toggle is always visible (lock screen + header) and the choice is
 * remembered on this device only — language is a terminal preference,
 * not shop data, so it never syncs to Supabase.
 */
export const DEFAULT_LANGUAGE: Language = "my";

export function isLanguage(value: unknown): value is Language {
  return value === "my" || value === "en";
}

/** Resolve a persisted/unknown value to a usable language. Pure, for tests. */
export function resolveLanguage(value: unknown): Language {
  return isLanguage(value) ? value : DEFAULT_LANGUAGE;
}

export function nextLanguage(current: Language): Language {
  return current === "my" ? "en" : "my";
}

function applyDocumentLanguage(language: Language) {
  if (typeof document !== "undefined") {
    // Lets CSS give Burmese text the extra line-height its diacritics need
    // and tells screen readers / font fallback which script to expect.
    document.documentElement.lang = language;
  }
}

interface LanguageState {
  language: Language;
  setLanguage: (language: Language) => void;
  toggleLanguage: () => void;
}

/** What is written to localStorage: the language and nothing else. */
export function persistedLanguageState(state: LanguageState): { language: Language } {
  return { language: state.language };
}

/**
 * Rehydrate: a corrupt or hand-edited stored value falls back to the
 * Burmese default instead of rendering blank labels.
 */
export function mergePersistedLanguage(
  persistedState: unknown,
  currentState: LanguageState
): LanguageState {
  const language = resolveLanguage(
    (persistedState as Partial<LanguageState> | undefined)?.language
  );
  applyDocumentLanguage(language);
  return { ...currentState, language };
}

export const useLanguageStore = create<LanguageState>()(
  persist(
    (set, get) => ({
      language: DEFAULT_LANGUAGE,
      setLanguage: (language) => {
        applyDocumentLanguage(language);
        set({ language });
      },
      toggleLanguage: () => {
        const language = nextLanguage(get().language);
        applyDocumentLanguage(language);
        set({ language });
      }
    }),
    {
      name: LANGUAGE_STORAGE_KEY,
      version: 1,
      merge: mergePersistedLanguage,
      partialize: persistedLanguageState
    }
  )
);

export function useLanguage(): Language {
  return useLanguageStore((state) => state.language);
}

/** `const t = useT(); t("cart.total")` — re-renders when language changes. */
export function useT(): Translator {
  const language = useLanguage();
  return useMemo(() => createTranslator(language), [language]);
}
