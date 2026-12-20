import { describe, expect, it } from "vitest";
import { DEFAULT_THEME, resolveTheme } from "./theme";

describe("theme preference", () => {
  it("defaults to liquid glass", () => {
    expect(DEFAULT_THEME).toBe("glass");
    expect(resolveTheme(null)).toBe("glass");
    expect(resolveTheme(undefined)).toBe("glass");
    expect(resolveTheme("")).toBe("glass");
  });

  it("keeps classic when the shop chose it", () => {
    expect(resolveTheme("classic")).toBe("classic");
  });

  it("falls back to glass for unknown values", () => {
    expect(resolveTheme("dark")).toBe("glass");
    expect(resolveTheme("GLASS")).toBe("glass");
  });
});
