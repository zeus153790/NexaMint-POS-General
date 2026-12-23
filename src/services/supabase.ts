import { createClient } from "@supabase/supabase-js";
import { IS_SUPABASE_CONFIGURED } from "../config/appMode";

const supabaseUrlValue = import.meta.env.VITE_SUPABASE_URL?.trim();
const supabasePublishableKeyValue = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();

/**
 * True only when both Supabase env vars are set. When false the app is either
 * in explicit demo mode (VITE_DEMO_MODE=true) or shows the setup-error
 * screen; it never silently treats a missing config as a local demo.
 * See src/config/appMode.ts.
 */
export const isSupabaseConfigured = IS_SUPABASE_CONFIGURED;

/** Public project URL + publishable key (safe in the browser bundle). */
export const supabaseUrl = supabaseUrlValue;
export const supabasePublishableKey = supabasePublishableKeyValue;

export const supabase =
  isSupabaseConfigured && supabaseUrlValue && supabasePublishableKeyValue
    ? createClient(supabaseUrlValue, supabasePublishableKeyValue, {
        auth: {
          autoRefreshToken: true,
          persistSession: true,
          // Security audit M2: no magic-link/OAuth flow exists; parsing a
          // session from the URL only enables session fixation via a
          // crafted #access_token link.
          detectSessionInUrl: false
        }
      })
    : null;
