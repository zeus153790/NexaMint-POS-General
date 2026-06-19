import { isSupabaseConfigured, supabase } from "./supabase";
import type { ClientAccount, CreateClientInput } from "../types/pos";
import { defaultPreset, shopPresets } from "../data/presets";

const platformClientSelect =
  "id, auth_user_id, store_id, business_name, owner_name, owner_email, cashier_pin, plan, preset_id, modules, monthly_price, setup_fee, trial_ends_at, is_active, notes, created_at, updated_at";

export interface ProvisionClientResult {
  client?: ClientAccount;
  skippedReason?: string;
  error?: string;
}

export interface PlatformClientSyncResult {
  clients?: ClientAccount[];
  client?: ClientAccount;
  skippedReason?: string;
  error?: string;
}

interface PlatformClientRow {
  id: string;
  auth_user_id: string | null;
  store_id: string | null;
  business_name: string;
  owner_name: string | null;
  owner_email: string;
  cashier_pin: string | null;
  plan: ClientAccount["plan"];
  preset_id: string | null;
  modules: string[] | null;
  monthly_price: number | string | null;
  setup_fee: number | string | null;
  trial_ends_at: string | null;
  is_active: boolean;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

interface CounterRow {
  id: string;
  store_id: string;
  name: string;
  accent: string;
}

function mapPlatformClient(row: PlatformClientRow, counters: CounterRow[]): ClientAccount {
  const preset = shopPresets.find((item) => item.id === row.preset_id) ?? defaultPreset;
  const storeCounters = counters
    .filter((counter) => counter.store_id === row.store_id)
    .map((counter) => ({
      id: counter.id,
      name: counter.name,
      accent: counter.accent
    }));

  return {
    id: row.id,
    storeId: row.store_id ?? undefined,
    authUserId: row.auth_user_id ?? undefined,
    businessName: row.business_name,
    ownerName: row.owner_name ?? "",
    ownerEmail: row.owner_email,
    plan: row.plan,
    presetId: row.preset_id ?? preset.id,
    modules: (row.modules?.length ? row.modules : preset.modules) as ClientAccount["modules"],
    counters: storeCounters.length ? storeCounters : preset.counters,
    monthlyPrice: Number(row.monthly_price ?? 0),
    setupFee: Number(row.setup_fee ?? 0),
    trialEndsAt: row.trial_ends_at ?? "",
    isActive: row.is_active,
    cashierPin: row.cashier_pin ?? "1234",
    provisionStatus: "provisioned",
    notes: row.notes ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export async function provisionPlatformClient(input: CreateClientInput): Promise<ProvisionClientResult> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured. Client was saved locally only." };
  }

  const { data, error } = await supabase.functions.invoke<{ client: ClientAccount }>("create-platform-client", {
    body: input
  });

  if (error) {
    return { error: error.message };
  }

  return { client: data?.client };
}

export async function listPlatformClients(): Promise<PlatformClientSyncResult> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured. Showing local clients only." };
  }

  const { data: clientRows, error } = await supabase
    .from("platform_clients")
    .select(platformClientSelect)
    .order("created_at", { ascending: false });

  if (error) {
    return { error: error.message };
  }

  const storeIds = Array.from(
    new Set((clientRows ?? []).map((client) => client.store_id).filter(Boolean) as string[])
  );

  let counters: CounterRow[] = [];
  if (storeIds.length) {
    const { data: counterRows, error: counterError } = await supabase
      .from("counters")
      .select("id, store_id, name, accent")
      .in("store_id", storeIds);

    if (counterError) {
      return { error: counterError.message };
    }
    counters = (counterRows ?? []) as CounterRow[];
  }

  return {
    clients: ((clientRows ?? []) as PlatformClientRow[]).map((row) => mapPlatformClient(row, counters))
  };
}

export async function updatePlatformClientModules(client: ClientAccount, modules: ClientAccount["modules"]) {
  if (!isSupabaseConfigured || !supabase || !client.storeId) {
    return { skippedReason: "Supabase is not configured or this client is local only." };
  }

  const { error: clientError } = await supabase
    .from("platform_clients")
    .update({ modules, updated_at: new Date().toISOString() })
    .eq("id", client.id);

  if (clientError) {
    return { error: clientError.message };
  }

  const { error: deleteError } = await supabase.from("store_modules").delete().eq("store_id", client.storeId);
  if (deleteError) {
    return { error: deleteError.message };
  }

  const { error: insertError } = await supabase.from("store_modules").insert(
    modules.map((moduleKey) => ({
      store_id: client.storeId,
      module_key: moduleKey,
      is_enabled: true
    }))
  );

  if (insertError) {
    return { error: insertError.message };
  }

  return {};
}

export async function updatePlatformClientStatus(client: ClientAccount, isActive: boolean) {
  if (!isSupabaseConfigured || !supabase || !client.storeId) {
    return { skippedReason: "Supabase is not configured or this client is local only." };
  }

  const { error } = await supabase
    .from("platform_clients")
    .update({ is_active: isActive, updated_at: new Date().toISOString() })
    .eq("id", client.id);

  if (error) {
    return { error: error.message };
  }

  return {};
}

export async function signInPlatformAdmin(
  email: string,
  password: string
): Promise<{ error?: string; skippedReason?: string }> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured. Use the local owner admin PIN for now." };
  }

  await supabase.auth.signOut();

  const {
    data: { user },
    error
  } = await supabase.auth.signInWithPassword({
    email,
    password
  });

  if (error) {
    return { error: error.message };
  }

  if (user?.app_metadata?.role !== "super_admin") {
    await supabase.auth.signOut();
    return { error: "This account is not allowed to open the owner admin side." };
  }

  return {};
}

export async function signInPlatformClientOwner(
  email: string,
  password: string
): Promise<PlatformClientSyncResult> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured. Use local client PIN login for now." };
  }

  await supabase.auth.signOut();

  const {
    data: { user },
    error: signInError
  } = await supabase.auth.signInWithPassword({
    email,
    password
  });

  if (signInError) {
    return { error: signInError.message };
  }

  if (user?.app_metadata?.role === "super_admin") {
    await supabase.auth.signOut();
    return { error: "Use the Owner Admin login for platform admin accounts." };
  }

  const authUserResult = user?.id
    ? await supabase.from("platform_clients").select(platformClientSelect).eq("auth_user_id", user.id).limit(1)
    : { data: [], error: null };

  if (authUserResult.error) {
    return { error: authUserResult.error.message };
  }

  let row = (authUserResult.data?.[0] ?? null) as PlatformClientRow | null;
  if (!row) {
    const { data: clientRows, error } = await supabase
      .from("platform_clients")
      .select(platformClientSelect)
      .eq("owner_email", email)
      .limit(1);

    if (error) {
      return { error: error.message };
    }

    row = (clientRows?.[0] ?? null) as PlatformClientRow | null;
  }

  if (!row) {
    return { error: "No POS client account found for this owner email." };
  }

  let counters: CounterRow[] = [];
  if (row.store_id) {
    const { data: counterRows, error: counterError } = await supabase
      .from("counters")
      .select("id, store_id, name, accent")
      .eq("store_id", row.store_id);

    if (counterError) {
      return { error: counterError.message };
    }
    counters = (counterRows ?? []) as CounterRow[];
  }

  return { client: mapPlatformClient(row, counters) };
}

export async function signOutPlatformSession() {
  if (!isSupabaseConfigured || !supabase) {
    return;
  }

  await supabase.auth.signOut();
}
