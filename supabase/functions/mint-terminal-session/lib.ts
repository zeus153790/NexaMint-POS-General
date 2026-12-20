// Pure helpers for the mint-terminal-session Edge Function.
//
// This file intentionally has no Deno globals and no imports so the exact
// claim-building, CORS, and signing code that runs in the Edge Function is
// unit-tested by vitest (src/services/terminalRealtime.test.ts). The Deno
// entry point (index.ts) owns env access, the database lookup, and HTTP.
//
// Security model (see docs/auth-model.md):
// - The signing key lives ONLY in the Edge Function environment. It is the
//   project's JWT signing key (imported ES256 private JWK, preferred) or the
//   legacy HS256 JWT secret. Either one can technically forge any JWT, so
//   this function is the only place it may exist outside Supabase itself:
//   never in the frontend, never in git, never in a VITE_* variable.
// - A JWT is minted only after the database re-validates the existing
//   PIN-issued terminal session (device, staff, branch, expiry, revocation).
//   The PIN itself is never seen by this function and PIN lockout logic in
//   verify_cashier_pin is untouched.
// - Claims are constrained in code below: role is always "authenticated"
//   (never service_role), sub is the store_members.id of the cashier, and
//   store/branch/terminal/staff come from the server-side session identity,
//   never from the request body.

export const TERMINAL_JWT_TTL_SECONDS = 20 * 60;

export interface TerminalSessionIdentity {
  sessionId: string;
  deviceId: string;
  memberId: string;
  memberRole: "cashier" | "manager";
  branchId: string;
  /** ISO timestamp when the underlying 12h terminal session expires. */
  sessionExpiresAt: string;
}

export interface TerminalJwtClaims {
  iss: string;
  aud: "authenticated";
  role: "authenticated";
  sub: string;
  iat: number;
  exp: number;
  pos_terminal: true;
  store_id: string;
  branch_id: string;
  terminal_id: string;
  staff_id: string;
  staff_role: "cashier" | "manager";
  terminal_session_id: string;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/**
 * Build the JWT claims for a validated terminal session.
 *
 * exp is the earlier of now + TTL and the terminal session's own expiry, so
 * a realtime JWT can never outlive the PIN session it was minted from.
 * Returns null when the session is already expired (caller must not mint).
 */
export function buildTerminalJwtClaims(input: {
  supabaseUrl: string;
  storeId: string;
  identity: TerminalSessionIdentity;
  nowSeconds: number;
  ttlSeconds?: number;
}): TerminalJwtClaims | null {
  const { identity } = input;
  const sessionExpirySeconds = Math.floor(
    new Date(identity.sessionExpiresAt).getTime() / 1000
  );
  if (!Number.isFinite(sessionExpirySeconds) || sessionExpirySeconds <= input.nowSeconds) {
    return null;
  }
  const ttl = input.ttlSeconds ?? TERMINAL_JWT_TTL_SECONDS;
  const exp = Math.min(input.nowSeconds + ttl, sessionExpirySeconds);
  return {
    iss: `${input.supabaseUrl.replace(/\/+$/, "")}/auth/v1`,
    aud: "authenticated",
    role: "authenticated",
    // store_members.id is a uuid but is NOT an auth.users id: cashier/manager
    // profiles have user_id = null, so auth.uid() (= sub) can never match an
    // owner_user_id or store_members.user_id owner check. Owner policies
    // therefore stay false for terminal JWTs.
    sub: identity.memberId,
    iat: input.nowSeconds,
    exp,
    pos_terminal: true,
    store_id: input.storeId,
    branch_id: identity.branchId,
    terminal_id: identity.deviceId,
    staff_id: identity.memberId,
    staff_role: identity.memberRole,
    terminal_session_id: identity.sessionId
  };
}

/**
 * CORS is an explicit allowlist, never "*": same contract as
 * create-platform-client. ALLOWED_ORIGIN is a comma-separated list of exact
 * origins; until it contains the POS origin, no
 * Access-Control-Allow-Origin header is emitted and browsers block the call
 * (fail closed, frontend falls back to polling).
 */
export function corsHeadersFor(
  requestOrigin: string | null,
  allowedOriginSetting: string | undefined
): Record<string, string> {
  const allowedOrigins = (allowedOriginSetting ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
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

/** Length-checked constant-time-ish string comparison for API keys. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return diff === 0;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function encodeJsonSegment(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

export interface Es256PrivateJwk {
  kty: "EC";
  crv: "P-256";
  kid: string;
  x: string;
  y: string;
  d: string;
}

/**
 * Parse + validate the TERMINAL_JWT_SIGNING_KEY secret: the private JWK
 * generated by `supabase gen signing-key --algorithm ES256` and imported
 * into the dashboard as a standby key, then rotated to active. The kid in
 * the JWK must match the imported key exactly or Supabase rejects tokens.
 */
export function parseEs256PrivateJwk(raw: string | undefined): Es256PrivateJwk | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<Es256PrivateJwk>;
    if (
      parsed.kty !== "EC" ||
      parsed.crv !== "P-256" ||
      !isUuid(parsed.kid) ||
      typeof parsed.x !== "string" ||
      !parsed.x ||
      typeof parsed.y !== "string" ||
      !parsed.y ||
      typeof parsed.d !== "string" ||
      !parsed.d
    ) {
      return null;
    }
    return parsed as Es256PrivateJwk;
  } catch {
    return null;
  }
}

export async function signJwtEs256(
  claims: TerminalJwtClaims,
  privateJwk: Es256PrivateJwk
): Promise<string> {
  const header = { alg: "ES256", typ: "JWT", kid: privateJwk.kid };
  const signingInput = `${encodeJsonSegment(header)}.${encodeJsonSegment(claims)}`;
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: privateJwk.kty, crv: privateJwk.crv, x: privateJwk.x, y: privateJwk.y, d: privateJwk.d },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  // WebCrypto ECDSA signatures are already raw r||s, the JWS ES256 format.
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export async function signJwtHs256(
  claims: TerminalJwtClaims,
  secret: string,
  kid?: string
): Promise<string> {
  const header: Record<string, string> = { alg: "HS256", typ: "JWT" };
  if (kid) {
    header.kid = kid;
  }
  const signingInput = `${encodeJsonSegment(header)}.${encodeJsonSegment(claims)}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export type SigningConfig =
  | { kind: "es256"; privateJwk: Es256PrivateJwk }
  | { kind: "hs256"; secret: string; kid?: string }
  | { kind: "not_configured" }
  | { kind: "invalid" };

/**
 * Resolve signing configuration from Edge Function secrets. ES256 (imported
 * signing key) wins over the legacy HS256 secret when both are set, so a
 * project can migrate without a flag day: set the JWK, verify Live mode,
 * then delete the HS256 secret.
 */
export function resolveSigningConfig(env: {
  TERMINAL_JWT_SIGNING_KEY?: string;
  TERMINAL_JWT_HS256_SECRET?: string;
  SUPABASE_JWT_SECRET?: string;
  TERMINAL_JWT_KID?: string;
}): SigningConfig {
  if (env.TERMINAL_JWT_SIGNING_KEY) {
    const privateJwk = parseEs256PrivateJwk(env.TERMINAL_JWT_SIGNING_KEY);
    return privateJwk ? { kind: "es256", privateJwk } : { kind: "invalid" };
  }
  const secret = env.TERMINAL_JWT_HS256_SECRET || env.SUPABASE_JWT_SECRET;
  if (secret) {
    return { kind: "hs256", secret, kid: env.TERMINAL_JWT_KID || undefined };
  }
  return { kind: "not_configured" };
}

export async function signTerminalJwt(
  claims: TerminalJwtClaims,
  config: Exclude<SigningConfig, { kind: "not_configured" } | { kind: "invalid" }>
): Promise<string> {
  return config.kind === "es256"
    ? signJwtEs256(claims, config.privateJwk)
    : signJwtHs256(claims, config.secret, config.kid);
}
