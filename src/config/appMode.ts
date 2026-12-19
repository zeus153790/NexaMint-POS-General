/**
 * Fail-closed application mode resolution.
 *
 * The app has exactly three modes, decided at build time from Vite env vars:
 *
 * - "configured": both VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY are
 *   set. This is the only mode a real shop deployment may run in. A demo flag
 *   present alongside real Supabase config is ignored, never the reverse.
 * - "demo": Supabase config is absent AND VITE_DEMO_MODE is explicitly "true".
 *   Demo seed data and demo PINs are loaded (via dynamic import in main.tsx)
 *   only in this mode, so they are compiled out of normal production builds.
 *   Never set VITE_DEMO_MODE on a deployed shop environment.
 * - "setup-error": Supabase config is absent and demo mode was not explicitly
 *   requested. The app shows a setup-error screen instead of silently falling
 *   back to local demo data (the previous fail-open behavior).
 */

export type AppMode = "configured" | "demo" | "setup-error";

export interface AppModeEnv {
  supabaseUrl?: string;
  supabasePublishableKey?: string;
  demoMode?: string;
}

export interface AppModeResult {
  mode: AppMode;
  /** Names of the required Supabase env vars that are missing/blank. */
  missingEnvVars: string[];
}

function isPresent(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function resolveAppMode(env: AppModeEnv): AppModeResult {
  const missingEnvVars: string[] = [];
  if (!isPresent(env.supabaseUrl)) {
    missingEnvVars.push("VITE_SUPABASE_URL");
  }
  if (!isPresent(env.supabasePublishableKey)) {
    missingEnvVars.push("VITE_SUPABASE_PUBLISHABLE_KEY");
  }

  if (missingEnvVars.length === 0) {
    return { mode: "configured", missingEnvVars };
  }

  if (typeof env.demoMode === "string" && env.demoMode.trim().toLowerCase() === "true") {
    return { mode: "demo", missingEnvVars };
  }

  return { mode: "setup-error", missingEnvVars };
}

// The constants below are written as direct import.meta.env expressions (not
// derived through resolveAppMode) so Vite/Rollup can statically replace the
// env values at build time and dead-code-eliminate the demo-only code paths
// from builds that do not set VITE_DEMO_MODE=true.
export const IS_SUPABASE_CONFIGURED = Boolean(
  import.meta.env.VITE_SUPABASE_URL?.trim() && import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim()
);

export const IS_DEMO_MODE =
  import.meta.env.VITE_DEMO_MODE?.trim().toLowerCase() === "true" && !IS_SUPABASE_CONFIGURED;

export const IS_SETUP_ERROR = !IS_SUPABASE_CONFIGURED && !IS_DEMO_MODE;

const resolved = resolveAppMode({
  supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
  supabasePublishableKey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
  demoMode: import.meta.env.VITE_DEMO_MODE
});

export const APP_MODE: AppMode = resolved.mode;
export const MISSING_ENV_VARS: string[] = resolved.missingEnvVars;
