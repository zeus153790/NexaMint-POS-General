import { describe, expect, it } from "vitest";
import { en, formatTemplate, my, translate, type StringKey } from "./strings";
import {
  DEFAULT_LANGUAGE,
  isLanguage,
  mergePersistedLanguage,
  nextLanguage,
  persistedLanguageState,
  resolveLanguage,
  useLanguageStore
} from "./language";

const enKeys = Object.keys(en) as StringKey[];
const myKeys = Object.keys(my) as StringKey[];

function placeholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

describe("dictionary completeness", () => {
  it("has exactly the same keys in Burmese and English", () => {
    expect([...myKeys].sort()).toEqual([...enKeys].sort());
    expect(enKeys.length).toBeGreaterThan(200);
  });

  it("has no empty or whitespace-only strings in either language", () => {
    for (const key of enKeys) {
      expect(en[key].trim(), `en ${key}`).not.toBe("");
      expect(my[key].trim(), `my ${key}`).not.toBe("");
    }
  });

  it("keeps the same {placeholders} in both languages so params never vanish", () => {
    for (const key of enKeys) {
      expect(placeholders(my[key]), key).toEqual(placeholders(en[key]));
    }
  });

  it("actually translates: Burmese strings contain Myanmar script, not copied English", () => {
    // A handful of entries are intentionally identical in both languages:
    // brand/technical terms shops already say in English.
    const sharedTerms = new Set<StringKey>([
      "nav.platformAdmin",
      "app.platformAdmin",
      "lock.platformAdmin",
      "lock.adminEmail",
      "lock.adminPassword",
      "lock.adminPin",
      "pay.thermalPrint",
      "sync.backend",
      "cart.discountPercent" // "%" symbol is identical in both languages
    ]);
    for (const key of enKeys) {
      if (sharedTerms.has(key)) continue;
      expect(my[key], key).not.toBe(en[key]);
      expect(my[key], key).toMatch(/[က-႟]/);
    }
  });

  it("keeps Western numerals in Burmese strings (no Myanmar digits)", () => {
    for (const key of enKeys) {
      expect(my[key], key).not.toMatch(/[၀-၉]/);
    }
  });
});

describe("translate", () => {
  it("returns the string for the requested language", () => {
    expect(translate("en", "cart.total")).toBe("Total");
    expect(translate("my", "cart.total")).toBe("စုစုပေါင်း");
    expect(translate("my", "pay.change")).toBe("ပြန်အမ်းငွေ");
  });

  it("fills template params in each language's own word order", () => {
    expect(translate("en", "toast.itemAdded", { name: "Tea" })).toBe("Tea added");
    expect(translate("my", "toast.itemAdded", { name: "Tea" })).toBe("Tea ထည့်ပြီးပြီ");
    expect(translate("my", "checkout.payAmount", { amount: "MMK 5,000" })).toBe(
      "MMK 5,000 ငွေချေရန်"
    );
  });

  it("leaves unknown placeholders untouched instead of printing undefined", () => {
    expect(formatTemplate("Hello {name}", {})).toBe("Hello {name}");
    expect(formatTemplate("Hello {name}")).toBe("Hello {name}");
    expect(translate("en", "orders.cancelReasonPrompt", { order: "LOCAL-1" })).toContain("LOCAL-1");
  });
});

describe("language selection", () => {
  it("defaults a fresh terminal to Burmese for the cashier flow", () => {
    expect(DEFAULT_LANGUAGE).toBe("my");
  });

  it("accepts only supported languages and falls back to the default", () => {
    expect(isLanguage("my")).toBe(true);
    expect(isLanguage("en")).toBe(true);
    expect(isLanguage("mm")).toBe(false);
    expect(isLanguage(undefined)).toBe(false);
    expect(resolveLanguage("en")).toBe("en");
    expect(resolveLanguage("my")).toBe("my");
    expect(resolveLanguage("garbage")).toBe("my");
    expect(resolveLanguage(null)).toBe("my");
    expect(resolveLanguage({ language: "en" })).toBe("my");
  });

  it("toggles between Burmese and English", () => {
    expect(nextLanguage("my")).toBe("en");
    expect(nextLanguage("en")).toBe("my");
  });

  it("persists only the language, never functions or other state", () => {
    expect(persistedLanguageState({ ...useLanguageStore.getState(), language: "en" })).toEqual({
      language: "en"
    });
  });

  it("rehydrating a corrupt stored value falls back to Burmese, a valid one is kept", () => {
    const current = useLanguageStore.getState();
    expect(mergePersistedLanguage({ language: "xx" }, current).language).toBe("my");
    expect(mergePersistedLanguage(undefined, current).language).toBe("my");
    expect(mergePersistedLanguage("en", current).language).toBe("my");
    expect(mergePersistedLanguage({ language: "en" }, current).language).toBe("en");
    // Actions survive rehydration.
    expect(typeof mergePersistedLanguage({ language: "en" }, current).toggleLanguage).toBe("function");
  });

  it("store set/toggle updates the active language", () => {
    useLanguageStore.getState().setLanguage("en");
    expect(useLanguageStore.getState().language).toBe("en");
    useLanguageStore.getState().toggleLanguage();
    expect(useLanguageStore.getState().language).toBe("my");
    useLanguageStore.getState().toggleLanguage();
    expect(useLanguageStore.getState().language).toBe("en");
    useLanguageStore.getState().setLanguage(DEFAULT_LANGUAGE);
  });
});
