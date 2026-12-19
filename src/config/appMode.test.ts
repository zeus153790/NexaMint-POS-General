import { describe, expect, it } from "vitest";
import { resolveAppMode } from "./appMode";

const configured = {
  supabaseUrl: "https://example.supabase.co",
  supabasePublishableKey: "publishable-key"
};

describe("resolveAppMode (fail-closed)", () => {
  it("is configured when both Supabase env vars are present", () => {
    expect(resolveAppMode(configured)).toEqual({ mode: "configured", missingEnvVars: [] });
  });

  it("ignores the demo flag when Supabase is configured", () => {
    expect(resolveAppMode({ ...configured, demoMode: "true" }).mode).toBe("configured");
  });

  it("fails closed with a setup error when env vars are missing and no demo flag is set", () => {
    expect(resolveAppMode({})).toEqual({
      mode: "setup-error",
      missingEnvVars: ["VITE_SUPABASE_URL", "VITE_SUPABASE_PUBLISHABLE_KEY"]
    });
  });

  it("fails closed when only one Supabase env var is present", () => {
    expect(resolveAppMode({ supabaseUrl: configured.supabaseUrl })).toEqual({
      mode: "setup-error",
      missingEnvVars: ["VITE_SUPABASE_PUBLISHABLE_KEY"]
    });
    expect(resolveAppMode({ supabasePublishableKey: configured.supabasePublishableKey })).toEqual({
      mode: "setup-error",
      missingEnvVars: ["VITE_SUPABASE_URL"]
    });
  });

  it("treats blank/whitespace env vars as missing", () => {
    expect(resolveAppMode({ supabaseUrl: "  ", supabasePublishableKey: "" }).mode).toBe("setup-error");
  });

  it("only enters demo mode behind the explicit VITE_DEMO_MODE=true flag", () => {
    expect(resolveAppMode({ demoMode: "true" }).mode).toBe("demo");
    expect(resolveAppMode({ demoMode: " TRUE " }).mode).toBe("demo");
    expect(resolveAppMode({ demoMode: "false" }).mode).toBe("setup-error");
    expect(resolveAppMode({ demoMode: "1" }).mode).toBe("setup-error");
    expect(resolveAppMode({ demoMode: "yes" }).mode).toBe("setup-error");
    expect(resolveAppMode({ demoMode: "" }).mode).toBe("setup-error");
  });

  it("reports missing vars even in demo mode, for diagnostics", () => {
    expect(resolveAppMode({ demoMode: "true" }).missingEnvVars).toEqual([
      "VITE_SUPABASE_URL",
      "VITE_SUPABASE_PUBLISHABLE_KEY"
    ]);
  });
});
