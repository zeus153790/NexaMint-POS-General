import { isSupabaseConfigured, supabase } from "./supabase";
import type { CashierRole, ClientAccount, CreateClientInput } from "../types/pos";
import { supportedModules } from "../data/capabilities";
import { defaultPreset, shopPresets } from "../data/presets";

const platformClientSelect =
  "id, auth_user_id, store_id, business_name, owner_name, owner_email, plan, preset_id, modules, monthly_price, setup_fee, trial_ends_at, is_active, notes, created_at, updated_at";
const platformClientBillingSelect = `${platformClientSelect}, subscription_status, current_period_end, grace_days`;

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

export interface CashierTerminalSessionResult {
  valid?: boolean;
  sessionToken?: string;
  expiresAt?: string;
  cashierId?: string;
  cashierName?: string;
  cashierRole?: CashierRole;
  branchId?: string;
  branchName?: string;
  deviceId?: string;
  terminalLabel?: string;
  error?: string;
  skippedReason?: string;
}

export interface CashierTerminalDeviceResult {
  deviceToken?: string;
  branchId?: string;
  branchName?: string;
  deviceId?: string;
  terminalLabel?: string;
  error?: string;
  skippedReason?: string;
}

interface PlatformClientRow {
  id: string;
  auth_user_id: string | null;
  store_id: string | null;
  business_name: string;
  owner_name: string | null;
  owner_email: string;
  plan: ClientAccount["plan"];
  preset_id: string | null;
  modules: string[] | null;
  monthly_price: number | string | null;
  setup_fee: number | string | null;
  trial_ends_at: string | null;
  subscription_status?: ClientAccount["subscriptionStatus"] | null;
  current_period_end?: string | null;
  grace_days?: number | null;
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
    // Older rows can contain planned module keys. Never let those reappear in
    // the platform console merely because they are stored in a legacy record.
    modules: supportedModules((row.modules?.length ? row.modules : preset.modules) as ClientAccount["modules"]),
    counters: storeCounters.length ? storeCounters : preset.counters,
    monthlyPrice: Number(row.monthly_price ?? 0),
    setupFee: Number(row.setup_fee ?? 0),
    trialEndsAt: row.trial_ends_at ?? "",
    subscriptionStatus: row.subscription_status ?? undefined,
    currentPeriodEnd: row.current_period_end ?? undefined,
    graceDays: row.grace_days === null || row.grace_days === undefined ? undefined : Number(row.grace_days),
    isActive: row.is_active,
    // Provisioned shops verify the PIN through a server RPC. Never persist it in the browser.
    cashierPin: "",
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
    body: { ...input, modules: supportedModules(input.modules) }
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

  // Billing columns arrive with the U4b migration; fall back to the
  // pre-migration select so the console keeps working until it is applied.
  let { data: clientRows, error } = await supabase
    .from("platform_clients")
    .select(platformClientBillingSelect)
    .order("created_at", { ascending: false });
  if (error) {
    const fallback = await supabase
      .from("platform_clients")
      .select(platformClientSelect)
      .order("created_at", { ascending: false });
    clientRows = fallback.data as typeof clientRows;
    error = fallback.error;
  }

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
      .in("store_id", storeIds)
      .eq("is_active", true);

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

  const supported = supportedModules(modules);
  const previous = supportedModules(client.modules);

  // Atomic path (U1 migration): platform_clients + store_modules change in
  // one database transaction, so a failure can never leave zero modules.
  const { error: rpcError } = await supabase.rpc("update_platform_client_modules", {
    target_client_id: client.id,
    module_keys: supported
  });
  if (!rpcError) {
    return {};
  }
  const rpcMissing =
    rpcError.code === "PGRST202" ||
    /could not find the function|function .* does not exist|schema cache/i.test(rpcError.message ?? "");
  if (!rpcMissing) {
    return { error: rpcError.message };
  }

  // Pre-migration fallback: old three-step sequence, but every failure
  // rolls back to the previous module set instead of stranding the shop.
  const rollback = async () => {
    await supabase!
      .from("platform_clients")
      .update({ modules: previous, updated_at: new Date().toISOString() })
      .eq("id", client.id);
    await supabase!.from("store_modules").delete().eq("store_id", client.storeId);
    if (previous.length) {
      await supabase!.from("store_modules").insert(
        previous.map((moduleKey) => ({ store_id: client.storeId, module_key: moduleKey, is_enabled: true }))
      );
    }
  };

  const { error: clientError } = await supabase
    .from("platform_clients")
    .update({ modules: supported, updated_at: new Date().toISOString() })
    .eq("id", client.id);
  if (clientError) {
    return { error: clientError.message };
  }

  const { error: deleteError } = await supabase.from("store_modules").delete().eq("store_id", client.storeId);
  if (deleteError) {
    await rollback();
    return { error: deleteError.message };
  }

  const { error: insertError } = await supabase.from("store_modules").insert(
    supported.map((moduleKey) => ({
      store_id: client.storeId,
      module_key: moduleKey,
      is_enabled: true
    }))
  );
  if (insertError) {
    await rollback();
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
    return { skippedReason: "Supabase is not configured. Use the local platform admin PIN for now." };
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
    return { error: "This account is not allowed to open platform administration." };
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
    return { error: "Use the Platform Admin login for platform admin accounts." };
  }

  return getCurrentPlatformClientOwner();
}

export async function getCurrentPlatformClientOwner(): Promise<PlatformClientSyncResult> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured." };
  }

  const { data: userResult, error: userError } = await supabase.auth.getUser();
  if (userError || !userResult.user) {
    return { error: "Your owner session has expired. Sign in again to continue." };
  }
  if (userResult.user.app_metadata?.role === "super_admin") {
    return { error: "This is a platform admin session, not a shop owner session." };
  }

  const { data: profileRows, error: profileError } = await supabase.rpc("get_current_platform_client");
  if (profileError) {
    return { error: profileError.message };
  }

  const row = ((profileRows ?? [])[0] ?? null) as PlatformClientRow | null;

  if (!row || row.auth_user_id !== userResult.user.id) {
    return { error: "No POS client account is linked to this signed-in user." };
  }

  let counters: CounterRow[] = [];
  if (row.store_id) {
    const { data: counterRows, error: counterError } = await supabase
      .from("counters")
      .select("id, store_id, name, accent")
      .eq("store_id", row.store_id)
      .eq("is_active", true);

    if (counterError) {
      return { error: counterError.message };
    }
    counters = (counterRows ?? []) as CounterRow[];
  }

  return { client: mapPlatformClient(row, counters) };
}

export async function registerCashierTerminalDevice(
  storeId: string,
  label = "POS terminal",
  branchId?: string
): Promise<CashierTerminalDeviceResult> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured. Use the local client PIN." };
  }

  if (!storeId) {
    return { error: "This shop does not have a Supabase store id." };
  }

  const {
    data: { session },
    error: sessionError
  } = await supabase.auth.getSession();
  if (sessionError || !session) {
    return { error: "Sign in with the shop owner account before setting up this terminal." };
  }

  const { data, error } = await supabase.rpc("register_cashier_terminal_device", {
    target_store_id: storeId,
    terminal_label: label.slice(0, 120),
    target_branch_id: branchId ?? null
  });
  if (error) {
    return { error: error.message };
  }

  const device = Array.isArray(data) ? data[0] : data;
  return {
    deviceToken: typeof device?.device_token === "string" ? device.device_token : undefined,
    branchId: typeof device?.branch_id === "string" ? device.branch_id : undefined,
    branchName: typeof device?.branch_name === "string" ? device.branch_name : undefined,
    deviceId: typeof device?.device_id === "string" ? device.device_id : undefined,
    terminalLabel:
      typeof device?.registered_terminal_label === "string"
        ? device.registered_terminal_label
        : typeof device?.terminal_label === "string"
          ? device.terminal_label
          : undefined
  };
}

export async function verifyPlatformClientCashierPin(
  storeId: string,
  pin: string,
  terminalDeviceToken: string
): Promise<CashierTerminalSessionResult> {
  if (!isSupabaseConfigured || !supabase) {
    return { skippedReason: "Supabase is not configured. Use the local client PIN." };
  }

  if (!storeId || !pin.trim() || !terminalDeviceToken) {
    return { valid: false };
  }

  const { data, error } = await supabase.rpc("verify_cashier_pin", {
    target_store_id: storeId,
    supplied_pin: pin,
    terminal_device_token: terminalDeviceToken
  });

  if (error) {
    return { error: error.message };
  }

  const terminalSession = Array.isArray(data) ? data[0] : data;
  const sessionToken = terminalSession?.session_token;
  const expiresAt = terminalSession?.expires_at;
  const cashierRole = terminalSession?.cashier_role;
  return {
    valid: Boolean(sessionToken && expiresAt),
    sessionToken: typeof sessionToken === "string" ? sessionToken : undefined,
    expiresAt: typeof expiresAt === "string" ? expiresAt : undefined,
    cashierId: typeof terminalSession?.cashier_id === "string" ? terminalSession.cashier_id : undefined,
    cashierName: typeof terminalSession?.cashier_name === "string" ? terminalSession.cashier_name : undefined,
    cashierRole: cashierRole === "manager" || cashierRole === "cashier" ? cashierRole : undefined,
    branchId: typeof terminalSession?.branch_id === "string" ? terminalSession.branch_id : undefined,
    branchName: typeof terminalSession?.branch_name === "string" ? terminalSession.branch_name : undefined,
    deviceId: typeof terminalSession?.device_id === "string" ? terminalSession.device_id : undefined,
    terminalLabel: typeof terminalSession?.terminal_label === "string" ? terminalSession.terminal_label : undefined
  };
}

export async function signOutPlatformSession(): Promise<{ error?: string }> {
  if (!isSupabaseConfigured || !supabase) {
    return {};
  }

  const { error } = await supabase.auth.signOut();
  return error ? { error: error.message } : {};
}
