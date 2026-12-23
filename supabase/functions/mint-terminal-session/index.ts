import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2.120.1";
import {
  buildTerminalJwtClaims,
  corsHeadersFor,
  isUuid,
  resolveSigningConfig,
  signTerminalJwt,
  timingSafeEqual,
  type TerminalSessionIdentity
} from "./lib.ts";

/**
 * mint-terminal-session: exchange a PIN-issued terminal session token for a
 * short-lived (20 min) Supabase JWT so a cashier terminal can join private
 * Realtime Broadcast channels (see docs/auth-model.md).
 *
 * verify_jwt is false for this function (supabase/config.toml): cashier
 * terminals have no Supabase Auth session, only the publishable key plus
 * their terminal session token. Authorization happens here instead:
 *   1. `apikey` header must be one of the project's publishable keys
 *      (public value; this only proves the caller is our app, it is NOT
 *      the security boundary).
 *   2. The terminal session token is re-validated server-side by
 *      public.get_terminal_session_identity (service_role only), which
 *      reuses app.cashier_terminal_identity: session unexpired/unrevoked,
 *      device registered/active, staff active with branch assignment,
 *      shop active. A revoked device or expired session cannot mint, so
 *      JWT refresh fails closed after revocation.
 *   3. CORS is the ALLOWED_ORIGIN allowlist, same as create-platform-client.
 *
 * Until a signing secret is configured (TERMINAL_JWT_SIGNING_KEY private
 * ES256 JWK, or legacy TERMINAL_JWT_HS256_SECRET / SUPABASE_JWT_SECRET),
 * this returns 501 terminal_jwt_not_configured and the frontend stays in
 * polling mode. Deploying this function before the dashboard key steps is
 * therefore safe.
 *
 * The PIN is never accepted here: initial login and locked-terminal reopen
 * still go through verify_cashier_pin with its failed-attempt lockout.
 * Refresh needs only the session token; the frontend mints only while the
 * terminal is unlocked and tears channels down on lock/logout.
 */

function readInjectedApiKeys(modernName: string, legacyName: string): string[] {
  const keys: string[] = [];
  const modernValue = Deno.env.get(modernName);
  if (modernValue) {
    try {
      const parsed = JSON.parse(modernValue) as Record<string, unknown>;
      for (const value of Object.values(parsed)) {
        if (typeof value === "string" && value) {
          keys.push(value);
        }
      }
    } catch {
      // Hosted Supabase provides the modern values as JSON. Fall back to the
      // legacy key below so existing projects remain deployable.
    }
  }
  const legacyValue = Deno.env.get(legacyName);
  if (legacyValue) {
    keys.push(legacyValue);
  }
  return keys;
}

// Best-effort per-isolate rate limit. The session token is 32 random bytes,
// so guessing is infeasible; this only blunts mint spam / log flooding from
// a single source. Real PIN brute-force protection stays in
// verify_cashier_pin (5 failures -> 5 minute device lockout).
const mintAttempts = new Map<string, { count: number; windowStart: number }>();
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 30;

function isRateLimited(key: string, now: number): boolean {
  // Security audit: evict expired entries and cap the map so rotating
  // IP/store keys cannot grow it without bound in a long-lived isolate.
  if (mintAttempts.size > 5000) {
    for (const [existingKey, existing] of mintAttempts) {
      if (now - existing.windowStart >= RATE_LIMIT_WINDOW_MS) {
        mintAttempts.delete(existingKey);
      }
    }
    if (mintAttempts.size > 10000) {
      mintAttempts.clear();
    }
  }
  const entry = mintAttempts.get(key);
  if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    mintAttempts.set(key, { count: 1, windowStart: now });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT_MAX;
}

Deno.serve(async (req) => {
  const cors = corsHeadersFor(req.headers.get("Origin"), Deno.env.get("ALLOWED_ORIGIN"));
  const respond = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" }
    });

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors });
  }
  if (req.method !== "POST") {
    return respond({ error: "method_not_allowed" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const publishableKeys = readInjectedApiKeys("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
  const secretKeys = readInjectedApiKeys("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !publishableKeys.length || !secretKeys.length) {
    return respond({ error: "function_env_not_configured" }, 500);
  }

  const presentedApiKey = req.headers.get("apikey") ?? "";
  if (!publishableKeys.some((key) => timingSafeEqual(key, presentedApiKey))) {
    // Count failed apikey attempts too (security audit): otherwise the
    // limiter never sees probing that fails before the body check.
    const probeIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
    isRateLimited(`${probeIp}:invalid_apikey`, Date.now());
    return respond({ error: "invalid_apikey" }, 401);
  }
  if (Number(req.headers.get("content-length") ?? 0) > 16384) {
    return respond({ error: "payload_too_large" }, 413);
  }

  const signingConfig = resolveSigningConfig({
    TERMINAL_JWT_SIGNING_KEY: Deno.env.get("TERMINAL_JWT_SIGNING_KEY") ?? undefined,
    TERMINAL_JWT_HS256_SECRET: Deno.env.get("TERMINAL_JWT_HS256_SECRET") ?? undefined,
    SUPABASE_JWT_SECRET: Deno.env.get("SUPABASE_JWT_SECRET") ?? undefined,
    TERMINAL_JWT_KID: Deno.env.get("TERMINAL_JWT_KID") ?? undefined
  });
  if (signingConfig.kind === "not_configured") {
    // Feature gate: frontend keeps polling until Zeus completes the
    // dashboard signing-key steps in docs/auth-model.md.
    return respond({ error: "terminal_jwt_not_configured" }, 501);
  }
  if (signingConfig.kind === "invalid") {
    return respond({ error: "terminal_jwt_signing_key_invalid" }, 500);
  }

  let rawInput: unknown;
  try {
    rawInput = await req.json();
  } catch {
    return respond({ error: "invalid_json" }, 400);
  }
  const input = (rawInput ?? {}) as { storeId?: unknown; sessionToken?: unknown };
  if (!isUuid(input.storeId) || typeof input.sessionToken !== "string" || !input.sessionToken) {
    return respond({ error: "storeId_and_sessionToken_required" }, 400);
  }
  // Session tokens are 64 hex chars (32 random bytes). Reject anything
  // wildly different before hitting the database.
  if (input.sessionToken.length > 512) {
    return respond({ error: "invalid_session" }, 401);
  }

  const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (isRateLimited(`${clientIp}:${input.storeId}`, Date.now())) {
    return respond({ error: "rate_limited" }, 429);
  }

  const adminClient = createClient(supabaseUrl, secretKeys[0], {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const { data, error } = await adminClient.rpc("get_terminal_session_identity", {
    target_store_id: input.storeId,
    terminal_token: input.sessionToken
  });
  if (error) {
    // Migration not applied yet (function missing) is a setup gate, not a
    // cashier error: report not-configured so the frontend keeps polling
    // quietly instead of treating the session as revoked.
    const message = error.message ?? "";
    if (message.includes("get_terminal_session_identity") || error.code === "PGRST202") {
      return respond({ error: "terminal_jwt_not_configured" }, 501);
    }
    return respond({ error: "identity_lookup_failed" }, 500);
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row) {
    // Expired, revoked, device removed, staff deactivated, or wrong store.
    return respond({ error: "invalid_session" }, 401);
  }

  const identity: TerminalSessionIdentity = {
    sessionId: row.session_id,
    deviceId: row.device_id,
    memberId: row.member_id,
    memberRole: row.member_role === "manager" ? "manager" : "cashier",
    branchId: row.branch_id,
    sessionExpiresAt: row.session_expires_at
  };
  const claims = buildTerminalJwtClaims({
    supabaseUrl,
    storeId: input.storeId,
    identity,
    nowSeconds: Math.floor(Date.now() / 1000)
  });
  if (!claims) {
    return respond({ error: "invalid_session" }, 401);
  }

  let accessToken: string;
  try {
    accessToken = await signTerminalJwt(claims, signingConfig);
  } catch {
    return respond({ error: "terminal_jwt_signing_failed" }, 500);
  }
  return respond({
    accessToken,
    expiresAt: new Date(claims.exp * 1000).toISOString(),
    storeId: claims.store_id,
    branchId: claims.branch_id,
    staffRole: claims.staff_role
  });
});
