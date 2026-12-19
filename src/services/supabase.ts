import { createClient } from "@supabase/supabase-js";
import { IS_SUPABASE_CONFIGURED } from "../config/appMode";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const supabasePublishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();

/**
 * True only when both Supabase env vars are set. When false the app is either
 * in explicit demo mode (VITE_DEMO_MODE=true) or shows the setup-error
 * screen; it never silently treats a missing config as a local demo.
 * See src/config/appMode.ts.
 */
export const isSupabaseConfigured = IS_SUPABASE_CONFIGURED;

export const supabase =
  isSupabaseConfigured && supabaseUrl && supabasePublishableKey
    ? createClient(supabaseUrl, supabasePublishableKey, {
        auth: {
          autoRefreshToken: true,
          persistSession: true,
          detectSessionInUrl: true
        }
      })
    : null;
