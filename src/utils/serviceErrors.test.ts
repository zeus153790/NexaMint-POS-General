import { describe, expect, it } from "vitest";
import { createTranslator } from "../i18n/strings";
import { localizeServiceError } from "./serviceErrors";

describe("localizeServiceError", () => {
  const t = createTranslator("my");
  it("maps known server errors to Burmese", () => {
    expect(localizeServiceError(t, "Only the shop owner can receive stock")).toContain("ပိုင်ရှင်");
    expect(localizeServiceError(t, "Expired stock cannot be sold: Milk")).toContain("သက်တမ်းကုန်");
    expect(localizeServiceError(t, "Supplier does not belong to this active store")).toContain("မတွေ့");
  });
  it("passes unknown errors through unchanged", () => {
    expect(localizeServiceError(t, "relation xyz does not exist")).toBe("relation xyz does not exist");
    expect(localizeServiceError(t, undefined)).toBeUndefined();
  });
});
