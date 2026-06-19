import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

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
  | "suppliers"
  | "promotions"
  | "reports"
  | "multi_branch"
  | "browser_print"
  | "escpos_print";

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

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json"
    }
  });
}

function trialEndFromDays(days: number) {
  const date = new Date();
  date.setDate(date.getDate() + Math.max(0, days));
  return date.toISOString();
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return jsonResponse({ error: "Supabase function env is not configured" }, 500);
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
    return jsonResponse({ error: "Not authenticated" }, 401);
  }

  if (user.app_metadata?.role !== "super_admin") {
    return jsonResponse({ error: "Super admin access required" }, 403);
  }

  const input = (await req.json()) as CreateClientInput;
  if (!input.businessName || !input.ownerEmail || !input.ownerPassword) {
    return jsonResponse({ error: "businessName, ownerEmail and ownerPassword are required" }, 400);
  }

  const trialEndsAt = trialEndFromDays(Number(input.trialDays || 30));
  const modules = input.modules?.length ? input.modules : ["manual_sales", "browser_print"];

  const { data: authUser, error: createUserError } = await adminClient.auth.admin.createUser({
    email: input.ownerEmail,
    password: input.ownerPassword,
    email_confirm: true,
    app_metadata: {
      role: "owner"
    },
    user_metadata: {
      name: input.ownerName || input.businessName
    }
  });

  if (createUserError || !authUser.user) {
    return jsonResponse({ error: createUserError?.message ?? "Failed to create auth user" }, 400);
  }

  const { data: store, error: storeError } = await adminClient
    .from("stores")
    .insert({
      owner_user_id: authUser.user.id,
      name: input.businessName,
      settings: {
        preset_id: input.presetId,
        cashier_pin: input.cashierPin
      }
    })
    .select("id")
    .single();

  if (storeError || !store) {
    await adminClient.auth.admin.deleteUser(authUser.user.id);
    return jsonResponse({ error: storeError?.message ?? "Failed to create store" }, 400);
  }

  const { data: preset } = await adminClient
    .from("shop_presets")
    .select("default_counters")
    .eq("id", input.presetId)
    .maybeSingle();

  const counters = Array.isArray(preset?.default_counters) ? preset.default_counters : [];

  const { error: memberError } = await adminClient.from("store_members").insert({
    store_id: store.id,
    user_id: authUser.user.id,
    name: input.ownerName || input.businessName,
    role: "owner",
    is_active: true
  });

  const { data: platformClient, error: clientError } = await adminClient
    .from("platform_clients")
    .insert({
      auth_user_id: authUser.user.id,
      cashier_pin: input.cashierPin || "1234",
      store_id: store.id,
      business_name: input.businessName,
      owner_name: input.ownerName || "",
      owner_email: input.ownerEmail,
      plan: input.plan || "starter",
      preset_id: input.presetId,
      modules,
      monthly_price: Number(input.monthlyPrice || 0),
      setup_fee: Number(input.setupFee || 0),
      trial_ends_at: trialEndsAt,
      is_active: true,
      notes: input.notes || null
    })
    .select("id, created_at, updated_at")
    .single();

  const { error: presetSettingsError } = await adminClient.from("store_preset_settings").insert({
    store_id: store.id,
    preset_id: input.presetId,
    settings: {
      plan: input.plan || "starter",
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
    return jsonResponse(
      {
        error: firstError.message,
        warning: "Provisioning was rolled back where possible. Review Supabase if this repeats."
      },
      400
    );
  }

  if (!platformClient) {
    await adminClient.auth.admin.deleteUser(authUser.user.id);
    return jsonResponse({ error: "Failed to read created platform client" }, 500);
  }

  return jsonResponse({
    client: {
      id: platformClient.id,
      storeId: store.id,
      authUserId: authUser.user.id,
      businessName: input.businessName,
      ownerName: input.ownerName || input.businessName,
      ownerEmail: input.ownerEmail,
      plan: input.plan || "starter",
      presetId: input.presetId,
      modules,
      counters: provisionedCounters,
      monthlyPrice: Number(input.monthlyPrice || 0),
      setupFee: Number(input.setupFee || 0),
      trialEndsAt,
      isActive: true,
      cashierPin: input.cashierPin || "1234",
      provisionStatus: "provisioned",
      notes: input.notes || "",
      createdAt: platformClient.created_at,
      updatedAt: platformClient.updated_at
    }
  });
});
