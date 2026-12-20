import { useEffect, useRef, useSyncExternalStore } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { supabase, supabasePublishableKey, supabaseUrl } from "./supabase";

/**
 * Realtime "refresh now" signals for cross-device sync (Phase B/C).
 *
 * Cashier terminals hold no Supabase Auth session, so they exchange their
 * PIN-issued terminal session token for a 20-minute JWT from the
 * mint-terminal-session Edge Function, then join private Broadcast channels
 * scoped to their store/branch. Owner sessions join the same channels with
 * their normal Auth JWT. Broadcast payloads are minimal
 * ({table, operation, store_id, branch_id, row_id}) and are never trusted as
 * state: every event only triggers the existing RPC refresh, which keeps
 * enforcing terminal/branch/cost rules server-side.
 *
 * Dual-run safety: until the Edge Function, signing secret, and migration
 * are configured in the dashboard, minting returns not-configured (or the
 * channel join is denied) and the app simply stays in polling mode with
 * the original intervals. Nothing here can break the till: every failure
 * path falls back to polling and retries quietly in the background.
 */

export type RealtimeMode = "polling" | "connecting" | "live";
export type PosRealtimeScope = "catalog" | "open_orders" | "cash_shifts";

export const POS_REALTIME_EVENT = "nexamint:pos-realtime";

// --- Shared mode state (header indicator + polling-interval relaxation) ---

let currentMode: RealtimeMode = "polling";
const modeListeners = new Set<() => void>();

function setRealtimeMode(mode: RealtimeMode) {
  if (currentMode === mode) return;
  currentMode = mode;
  for (const listener of modeListeners) listener();
}

export function getRealtimeMode(): RealtimeMode {
  return currentMode;
}

export function useRealtimeMode(): RealtimeMode {
  return useSyncExternalStore(
    (onStoreChange) => {
      modeListeners.add(onStoreChange);
      return () => modeListeners.delete(onStoreChange);
    },
    () => currentMode,
    () => "polling" as RealtimeMode
  );
}

/** Polling interval for a surface: relaxed only while realtime is live. */
export function pollingIntervalMs(normalMs: number, liveMs: number, mode: RealtimeMode): number {
  return mode === "live" ? liveMs : normalMs;
}

// --- Topics + payload parsing (pure, unit-tested) ---

export function posStoreTopic(storeId: string): string {
  return `pos:store:${storeId}`;
}

export function posBranchTopic(branchId: string): string {
  return `pos:branch:${branchId}`;
}

const TABLE_SCOPES: Record<string, PosRealtimeScope> = {
  products: "catalog",
  branch_inventory: "catalog",
  open_orders: "open_orders",
  cash_shifts: "cash_shifts"
};

/**
 * Validate a broadcast payload against this terminal's store/branch and map
 * it to a refresh scope. Anything unexpected returns null: a forged or
 * misrouted payload can at worst cause one extra RPC refresh, never state.
 */
export function parsePosChangePayload(
  payload: unknown,
  storeId: string,
  branchId: string
): PosRealtimeScope | null {
  if (!payload || typeof payload !== "object") return null;
  const data = payload as Record<string, unknown>;
  if (data.store_id !== storeId) return null;
  const scope = typeof data.table === "string" ? TABLE_SCOPES[data.table] : undefined;
  if (!scope) return null;
  // Catalog (products) is store-scoped; everything else must match branch.
  if (data.table !== "products" && data.branch_id !== branchId) return null;
  return scope;
}

// --- JWT minting ---

export type MintResult =
  | { status: "ok"; accessToken: string; expiresAt: string }
  | { status: "not_configured" }
  | { status: "invalid_session" }
  | { status: "error"; message: string };

/**
 * Exchange the terminal session token for a short-lived JWT. Direct fetch
 * (not functions.invoke) so the not-configured / invalid-session states are
 * distinguishable: not-configured means "keep polling", invalid-session
 * means the session was revoked/expired server-side.
 */
export async function mintTerminalJwt(
  storeId: string,
  sessionToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<MintResult> {
  if (!supabaseUrl || !supabasePublishableKey) {
    return { status: "not_configured" };
  }
  try {
    const response = await fetchImpl(`${supabaseUrl.replace(/\/+$/, "")}/functions/v1/mint-terminal-session`, {
      method: "POST",
      headers: {
        apikey: supabasePublishableKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ storeId, sessionToken })
    });
    const body = (await response.json().catch(() => ({}))) as {
      accessToken?: unknown;
      expiresAt?: unknown;
      error?: unknown;
    };
    if (response.ok && typeof body.accessToken === "string" && typeof body.expiresAt === "string") {
      return { status: "ok", accessToken: body.accessToken, expiresAt: body.expiresAt };
    }
    if (response.status === 501 || response.status === 404 || body.error === "terminal_jwt_not_configured") {
      // Function not deployed yet, signing secret not set, or migration not
      // applied: all are dashboard setup gates, not cashier errors.
      return { status: "not_configured" };
    }
    if (response.status === 401 && body.error === "invalid_session") {
      return { status: "invalid_session" };
    }
    return { status: "error", message: `mint failed (${response.status})` };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "mint failed" };
  }
}

/** Retry delay after a failed mint: setup gates retry slowly, errors back off. */
export function mintRetryDelayMs(attempt: number, status: MintResult["status"]): number {
  if (status === "not_configured") return 120_000;
  return Math.min(60_000, 5_000 * 2 ** Math.max(0, attempt));
}

/** Refresh the JWT two minutes before expiry (never sooner than 30s out). */
export function jwtRefreshDelayMs(expiresAt: string, now = Date.now()): number {
  const expiry = new Date(expiresAt).getTime();
  if (!Number.isFinite(expiry)) return 30_000;
  return Math.max(30_000, expiry - now - 120_000);
}

// --- React hook ---

export interface UsePosRealtimeOptions {
  enabled: boolean;
  /** terminal = mint JWT from session token; owner = use Auth session JWT. */
  kind: "terminal" | "owner" | null;
  storeId?: string;
  branchId?: string;
  sessionToken?: string;
  onScope: (scope: PosRealtimeScope) => void;
  /** Terminal session was revoked/expired server-side (mint refresh 401). */
  onSessionRevoked?: () => void;
}

export function usePosRealtime(options: UsePosRealtimeOptions): RealtimeMode {
  const mode = useRealtimeMode();
  const onScopeRef = useRef(options.onScope);
  onScopeRef.current = options.onScope;
  const onRevokedRef = useRef(options.onSessionRevoked);
  onRevokedRef.current = options.onSessionRevoked;
  const { enabled, kind, storeId, branchId, sessionToken } = options;

  useEffect(() => {
    if (!enabled || !kind || !storeId || !branchId || !supabase) {
      setRealtimeMode("polling");
      return;
    }
    if (kind === "terminal" && !sessionToken) {
      setRealtimeMode("polling");
      return;
    }

    const client = supabase;
    let disposed = false;
    let channels: RealtimeChannel[] = [];
    let subscribedCount = 0;
    let mintAttempt = 0;
    let retryTimer: number | undefined;
    let refreshTimer: number | undefined;
    const scopeTimers = new Map<PosRealtimeScope, number>();

    const clearTimers = () => {
      window.clearTimeout(retryTimer);
      window.clearTimeout(refreshTimer);
      for (const timer of scopeTimers.values()) window.clearTimeout(timer);
      scopeTimers.clear();
    };

    const removeChannels = () => {
      const toRemove = channels;
      channels = [];
      subscribedCount = 0;
      for (const channel of toRemove) {
        void client.removeChannel(channel).catch(() => undefined);
      }
    };

    const handlePayload = (payload: unknown) => {
      const scope = parsePosChangePayload(payload, storeId, branchId);
      if (!scope) return;
      // Coalesce bursts (a sale touches inventory + shift + held order)
      // into one refresh per scope.
      window.clearTimeout(scopeTimers.get(scope));
      scopeTimers.set(
        scope,
        window.setTimeout(() => {
          if (!disposed) onScopeRef.current(scope);
        }, 300)
      );
    };

    const subscribe = () => {
      removeChannels();
      setRealtimeMode("connecting");
      const topics = [posStoreTopic(storeId), posBranchTopic(branchId)];
      channels = topics.map((topic) => {
        const channel = client.channel(topic, { config: { private: true } });
        channel.on("broadcast", { event: "pos_change" }, (message) => {
          handlePayload((message as { payload?: unknown }).payload);
        });
        channel.subscribe((status) => {
          if (disposed) return;
          if (status === "SUBSCRIBED") {
            subscribedCount += 1;
            if (subscribedCount >= topics.length) {
              mintAttempt = 0;
              setRealtimeMode("live");
              // Catch anything that changed while we were joining.
              onScopeRef.current("catalog");
              onScopeRef.current("open_orders");
              onScopeRef.current("cash_shifts");
            }
          } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
            // Policy/migration not applied yet, JWT rejected, or socket
            // dropped: polling covers us; retry the join with backoff.
            // (supabase-js also auto-reconnects the socket; a fresh
            // subscribe after removing channels is the reliable reset.)
            setRealtimeMode("polling");
            window.clearTimeout(retryTimer);
            retryTimer = window.setTimeout(() => {
              if (!disposed) void start();
            }, mintRetryDelayMs(mintAttempt, "error"));
            mintAttempt += 1;
          }
        });
        return channel;
      });
    };

    const scheduleRefresh = (expiresAt: string) => {
      window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        if (!disposed) void refreshJwt(expiresAt);
      }, jwtRefreshDelayMs(expiresAt));
    };

    const refreshJwt = async (currentExpiresAt: string) => {
      if (kind !== "terminal" || !sessionToken) return;
      const result = await mintTerminalJwt(storeId, sessionToken);
      if (disposed) return;
      if (result.status === "ok") {
        // Presenting a fresh JWT re-evaluates channel authorization, so a
        // device revoked since join loses access at this point at latest.
        await client.realtime.setAuth(result.accessToken).catch(() => undefined);
        scheduleRefresh(result.expiresAt);
        return;
      }
      if (result.status === "invalid_session") {
        removeChannels();
        setRealtimeMode("polling");
        onRevokedRef.current?.();
        return;
      }
      // Transient/setup failure: keep the current channel until its JWT
      // expires, retrying the mint meanwhile; after expiry fall back to
      // the normal start loop (polling + retry).
      if (new Date(currentExpiresAt).getTime() > Date.now() + 30_000) {
        window.clearTimeout(refreshTimer);
        refreshTimer = window.setTimeout(() => {
          if (!disposed) void refreshJwt(currentExpiresAt);
        }, 30_000);
      } else {
        removeChannels();
        setRealtimeMode("polling");
        void start();
      }
    };

    const start = async (): Promise<void> => {
      if (disposed) return;
      if (kind === "owner") {
        // Use the signed-in owner session JWT for Realtime authorization.
        await client.realtime.setAuth().catch(() => undefined);
        if (!disposed) subscribe();
        return;
      }
      const result = await mintTerminalJwt(storeId, sessionToken ?? "");
      if (disposed) return;
      if (result.status === "ok") {
        await client.realtime.setAuth(result.accessToken).catch(() => undefined);
        if (disposed) return;
        subscribe();
        scheduleRefresh(result.expiresAt);
        return;
      }
      setRealtimeMode("polling");
      if (result.status === "invalid_session") {
        onRevokedRef.current?.();
        return;
      }
      retryTimer = window.setTimeout(() => {
        if (!disposed) void start();
      }, mintRetryDelayMs(mintAttempt, result.status));
      mintAttempt += 1;
    };

    void start();

    return () => {
      disposed = true;
      clearTimers();
      removeChannels();
      setRealtimeMode("polling");
      if (kind === "terminal") {
        // Drop the terminal JWT from Realtime so a locked/logged-out till
        // holds no live credential. If an owner session exists (owner
        // visit after cashier), its token is restored by supabase-js auth
        // handling on sign-in; only clear when there is no owner session.
        void client.auth
          .getSession()
          .then(({ data }) => {
            if (!data.session) return client.realtime.setAuth(null);
            return undefined;
          })
          .catch(() => undefined);
      }
    };
  }, [enabled, kind, storeId, branchId, sessionToken]);

  return mode;
}
