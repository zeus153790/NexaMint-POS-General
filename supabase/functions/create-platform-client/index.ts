import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2.120.1";

type PosModule =
  | "manual_sales"
  | "camera_scan"
  | "hardware_scan"
  | "companion_scanner"
  | "variants"
  | "batch_expiry"
  | "serial_warranty"
  | "counters"
  | "loyalty"
  | "customers"
  | "suppliers"
  | "promotions"
  | "reports"
  | "multi_branch"
  | "browser_print"
  | "escpos_print"
  | "expense_management"
  | "profit_loss_reports"
  | "open_orders"
  | "business_calculator"
  | "business_targets";

interface CreateClientInput {
  businessName: string;
  ownerName: string;
  ownerEmail: string;
  ownerPassword?: string;
  plan: "starter" | "growth" | "pro" | "enterprise";
  presetId: string;
  modules: PosModule[];
  monthlyPrice: number;
  setupFee: number;
  trialDays: number;
  cashierPin: string;
  notes?: string;
}

/**
 * CORS is an explicit allowlist, never "*".
 *
 * Set the ALLOWED_ORIGIN secret on this Edge Function to the deployed POS
 * origin (comma-separated for more than one, e.g. production + preview):
 *   supabase secrets set ALLOWED_ORIGIN=https://your-pos-domain.example
 * Until it is set, no Access-Control-Allow-Origin header is emitted, so
 * browsers block cross-origin calls (fail closed). This does not replace
 * authentication: every request still requires a super_admin JWT below.
 */
function corsHeadersFor(req: Request): Record<string, string> {
  const allowedOrigins = (Deno.env.get("ALLOWED_ORIGIN") ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const requestOrigin = req.headers.get("Origin") ?? "";
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin"
  };
  if (requestOrigin && allowedOrigins.includes(requestOrigin)) {
    headers["Access-Control-Allow-Origin"] = requestOrigin;
  }
  return headers;
}

const sellableModules = new Set<PosModule>([
  "manual_sales",
  "camera_scan",
  "hardware_scan",
  "counters",
  "customers",
  "reports",
  "multi_branch",
  "browser_print",
  "escpos_print",
  "expense_management",
  "profit_loss_reports",
  "open_orders",
  "business_calculator",
  "business_targets"
]);

function supportedModules(modules: PosModule[]) {
  const supported = Array.from(new Set(modules.filter((module) => sellableModules.has(module))));
  return supported.length ? supported : ["manual_sales", "browser_print"];
}

function jsonResponse(body: unknown, status: number, req: Request) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeadersFor(req),
      "Content-Type": "application/json"
    }
  });
}

function trialEndFromDays(days: number) {
  const date = new Date();
  date.setDate(date.getDate() + Math.max(0, Math.floor(days)));
  return date.toISOString();
}

function isValidEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function isNonNegativeMoney(value: unknown) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 && amount <= 1_000_000_000
    ? Math.round(amount * 100) / 100
    : null;
}

function isValidTrialDays(value: unknown) {
  const days = Number(value);
  return Number.isInteger(days) && days >= 0 && days <= 3650 ? days : null;
}

function readInjectedApiKey(modernName: string, legacyName: string) {
  const modernValue = Deno.env.get(modernName);
  if (modernValue) {
    try {
      const keys = JSON.parse(modernValue) as Record<string, unknown>;
      const defaultKey = keys.default;
      if (typeof defaultKey === "string" && defaultKey) {
        return defaultKey;
      }
    } catch {
      // Hosted Supabase provides the modern values as JSON. Fall back to legacy keys
      // so existing projects remain deployable during the API-key migration.
    }
  }

  return Deno.env.get(legacyName) ?? null;
}

Deno.serve(async (req) => {
  const respond = (body: unknown, status = 200) => jsonResponse(body, status, req);

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeadersFor(req) });
  }

  if (req.method !== "POST") {
    return respond({ error: "Method not allowed" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = readInjectedApiKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
  const serviceRoleKey = readInjectedApiKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");

  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return respond({ error: "Supabase function env is not configured" }, 500);
  }

  const authHeader = req.headers.get("Authorization") ?? "";
  const callerClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authHeader } }
  });
  const adminClient = createClient(supabaseUrl, serviceRoleKey);

  const {
    data: { user },
    error: userError
  } = await callerClient.auth.getUser();

  if (userError || !user) {
    return respond({ error: "Not authenticated" }, 401);
  }

  if (user.app_metadata?.role !== "super_admin") {
    return respond({ error: "Super admin access required" }, 403);
  }

  if (Number(req.headers.get("content-length") ?? 0) > 65536) {
    return respond({ error: "Payload too large" }, 413);
  }
  let rawInput: unknown;
  try {
    rawInput = await req.json();
  } catch {
    return respond({ error: "Request body must be valid JSON" }, 400);
  }

  if (!rawInput || typeof rawInput !== "object") {
    return respond({ error: "Request body must be an object" }, 400);
  }

  const input = rawInput as Partial<CreateClientInput>;
  if (
    typeof input.businessName !== "string" ||
    typeof input.ownerEmail !== "string" ||
    typeof input.ownerPassword !== "string" ||
    typeof input.cashierPin !== "string" ||
    typeof input.presetId !== "string"
  ) {
    return respond({ error: "businessName, ownerEmail, ownerPassword, cashierPin, and presetId are required" }, 400);
  }

  const businessName = input.businessName.trim();
  const ownerName = typeof input.ownerName === "string" && input.ownerName.trim()
    ? input.ownerName.trim()
    : businessName;
  const ownerEmail = input.ownerEmail.trim().toLowerCase();
  const ownerPassword = input.ownerPassword;
  const cashierPin = input.cashierPin.trim();
  const plan = input.plan;
  const monthlyPrice = isNonNegativeMoney(input.monthlyPrice);
  const setupFee = isNonNegativeMoney(input.setupFee);
  const trialDays = isValidTrialDays(input.trialDays);
  const notes = typeof input.notes === "string" ? input.notes.trim().slice(0, 2000) : null;
  const requestedModules = Array.isArray(input.modules)
    ? input.modules.filter((module): module is PosModule => typeof module === "string")
    : [];

  if (!businessName || !ownerEmail || !ownerPassword || !cashierPin) {
    return respond({ error: "businessName, ownerEmail, ownerPassword, and cashierPin are required" }, 400);
  }

  if (businessName.length > 120 || ownerName.length > 120) {
    return respond({ error: "Business and owner names can be up to 120 characters" }, 400);
  }

  if (!isValidEmail(ownerEmail)) {
    return respond({ error: "Owner email is not valid" }, 400);
  }

  if (ownerPassword.length < 12) {
    return respond({ error: "Owner password must have at least twelve characters" }, 400);
  }

  if (!/^\d{4,12}$/.test(cashierPin)) {
    return respond({ error: "Cashier PIN must be 4 to 12 digits" }, 400);
  }

  if (!["starter", "growth", "pro", "enterprise"].includes(plan ?? "")) {
    return respond({ error: "Plan must be starter, growth, pro, or enterprise" }, 400);
  }

  const selectedPlan = plan as CreateClientInput["plan"];

  if (monthlyPrice === null || setupFee === null || trialDays === null) {
    return respond({ error: "Price, setup fee, and trial days must be valid non-negative values" }, 400);
  }

  const { data: preset, error: presetError } = await adminClient
    .from("shop_presets")
    .select("id, default_counters, default_modules")
    .eq("id", input.presetId)
    .maybeSingle();

  if (presetError) {
    return respond({ error: "Could not validate the selected shop preset" }, 500);
  }
  if (!preset) {
    return respond({ error: "Selected shop preset was not found" }, 400);
  }

  const trialEndsAt = trialEndFromDays(trialDays);
  const presetModules = Array.isArray(preset.default_modules)
    ? preset.default_modules.filter((module): module is PosModule => typeof module === "string")
    : [];
  const modules = supportedModules(requestedModules.length ? requestedModules : presetModules);

  const { data: authUser, error: createUserError } = await adminClient.auth.admin.createUser({
    email: ownerEmail,
    password: ownerPassword,
    email_confirm: true,
    app_metadata: {
      role: "owner"
    },
    user_metadata: {
      name: ownerName
    }
  });

  if (createUserError || !authUser.user) {
    console.error("create-platform-client: createUser failed", createUserError?.message);
    return respond({ error: "provisioning_failed" }, 400);
  }

  const { data: store, error: storeError } = await adminClient
    .from("stores")
    .insert({
      owner_user_id: authUser.user.id,
      name: businessName,
      settings: {
        preset_id: input.presetId
      }
    })
    .select("id")
    .single();

  if (storeError || !store) {
    await adminClient.auth.admin.deleteUser(authUser.user.id);
    console.error("create-platform-client: store insert failed", storeError?.message);
    return respond({ error: "provisioning_failed" }, 400);
  }

  const counters = Array.isArray(preset.default_counters)
    ? preset.default_counters.flatMap((counter) => {
        if (!counter || typeof counter !== "object") {
          return [];
        }
        const value = counter as { name?: unknown; accent?: unknown };
        const name = typeof value.name === "string" ? value.name.trim().slice(0, 80) : "";
        const accent = typeof value.accent === "string" && /^#[0-9a-fA-F]{6}$/.test(value.accent)
          ? value.accent.toLowerCase()
          : "#0f766e";
        return name ? [{ name, accent }] : [];
      })
    : [];

  const { error: memberError } = await adminClient.from("store_members").insert({
    store_id: store.id,
    user_id: authUser.user.id,
    name: ownerName,
    role: "owner",
    is_active: true
  });

  const { data: platformClient, error: clientError } = await adminClient
    .from("platform_clients")
    .insert({
      auth_user_id: authUser.user.id,
      cashier_pin: cashierPin,
      store_id: store.id,
      business_name: businessName,
      owner_name: ownerName,
      owner_email: ownerEmail,
      plan: selectedPlan,
      preset_id: input.presetId,
      modules,
      monthly_price: monthlyPrice,
      setup_fee: setupFee,
      trial_ends_at: trialEndsAt,
      is_active: true,
      notes
    })
    .select("id, created_at, updated_at")
    .single();

  const { error: presetSettingsError } = await adminClient.from("store_preset_settings").insert({
    store_id: store.id,
    preset_id: input.presetId,
    settings: {
      plan: selectedPlan,
      provisioned_by: user.id
    }
  });

  const { error: modulesError } = await adminClient.from("store_modules").insert(
    modules.map((moduleKey) => ({
      store_id: store.id,
      module_key: moduleKey,
      is_enabled: true
    }))
  );

  let provisionedCounters: Array<{ id: string; name: string; accent: string }> = [];
  const { data: counterRows, error: countersError } = counters.length
    ? await adminClient.from("counters").insert(
        counters.map((counter: { name: string; accent?: string }, index: number) => ({
          store_id: store.id,
          name: counter.name,
          accent: counter.accent ?? "#0f766e",
          sort_order: index
        }))
      ).select("id, name, accent")
    : { data: [], error: null };
  provisionedCounters = counterRows ?? [];

  const firstError = memberError || clientError || presetSettingsError || modulesError || countersError;
  if (firstError) {
    if (platformClient?.id) {
      await adminClient.from("platform_clients").delete().eq("id", platformClient.id);
    }
    await adminClient.auth.admin.deleteUser(authUser.user.id);
    console.error("create-platform-client: provisioning step failed", firstError.message);
    return respond(
      {
        error: "provisioning_failed",
        warning: "Provisioning was rolled back where possible. Review Supabase if this repeats."
      },
      400
    );
  }

  if (!platformClient) {
    await adminClient.auth.admin.deleteUser(authUser.user.id);
    return respond({ error: "Failed to read created platform client" }, 500);
  }

  return respond({
    client: {
      id: platformClient.id,
      storeId: store.id,
      authUserId: authUser.user.id,
      businessName,
      ownerName,
      ownerEmail,
      plan: selectedPlan,
      presetId: input.presetId,
      modules,
      counters: provisionedCounters,
      monthlyPrice,
      setupFee,
      trialEndsAt,
      isActive: true,
      // Cashier PINs are hashed by the database trigger and never returned to a browser.
      cashierPin: "",
      provisionStatus: "provisioned",
      notes: notes ?? "",
      createdAt: platformClient.created_at,
      updatedAt: platformClient.updated_at
    }
  });
});
