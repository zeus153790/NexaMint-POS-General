import { describe, expect, it } from "vitest";
import {
  buildTerminalJwtClaims,
  corsHeadersFor,
  parseEs256PrivateJwk,
  resolveSigningConfig,
  signJwtEs256,
  signJwtHs256,
  timingSafeEqual,
  type TerminalSessionIdentity
} from "../../supabase/functions/mint-terminal-session/lib";
import {
  jwtRefreshDelayMs,
  mintRetryDelayMs,
  parsePosChangePayload,
  pollingIntervalMs,
  posBranchTopic,
  posStoreTopic
} from "./terminalRealtime";

const STORE_ID = "11111111-1111-4111-8111-111111111111";
const BRANCH_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_BRANCH_ID = "33333333-3333-4333-8333-333333333333";
const MEMBER_ID = "44444444-4444-4444-8444-444444444444";
const DEVICE_ID = "55555555-5555-4555-8555-555555555555";
const SESSION_ID = "66666666-6666-4666-8666-666666666666";
const NOW = 1_800_000_000;

const identity: TerminalSessionIdentity = {
  sessionId: SESSION_ID,
  deviceId: DEVICE_ID,
  memberId: MEMBER_ID,
  memberRole: "cashier",
  branchId: BRANCH_ID,
  sessionExpiresAt: new Date((NOW + 12 * 3600) * 1000).toISOString()
};

function decodeSegment(segment: string): Record<string, unknown> {
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="))) as Record<
    string,
    unknown
  >;
}

describe("terminal JWT claims", () => {
  it("builds constrained authenticated claims from the server identity", () => {
    const claims = buildTerminalJwtClaims({
      supabaseUrl: "https://example.supabase.co/",
      storeId: STORE_ID,
      identity,
      nowSeconds: NOW
    });
    expect(claims).toMatchObject({
      iss: "https://example.supabase.co/auth/v1",
      aud: "authenticated",
      role: "authenticated",
      sub: MEMBER_ID,
      iat: NOW,
      exp: NOW + 20 * 60,
      pos_terminal: true,
      store_id: STORE_ID,
      branch_id: BRANCH_ID,
      terminal_id: DEVICE_ID,
      staff_id: MEMBER_ID,
      staff_role: "cashier",
      terminal_session_id: SESSION_ID
    });
    // Never owner/platform elevation material.
    expect(claims).not.toHaveProperty("app_metadata");
    expect(claims?.role).not.toBe("service_role");
  });

  it("caps expiry at the terminal session expiry", () => {
    const claims = buildTerminalJwtClaims({
      supabaseUrl: "https://example.supabase.co",
      storeId: STORE_ID,
      identity: { ...identity, sessionExpiresAt: new Date((NOW + 300) * 1000).toISOString() },
      nowSeconds: NOW
    });
    expect(claims?.exp).toBe(NOW + 300);
  });

  it("refuses to mint for an expired session", () => {
    const claims = buildTerminalJwtClaims({
      supabaseUrl: "https://example.supabase.co",
      storeId: STORE_ID,
      identity: { ...identity, sessionExpiresAt: new Date((NOW - 1) * 1000).toISOString() },
      nowSeconds: NOW
    });
    expect(claims).toBeNull();
  });
});

describe("terminal JWT signing", () => {
  it("signs ES256 with the imported-key kid and a verifiable signature", async () => {
    const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify"
    ]);
    const jwk = (await crypto.subtle.exportKey("jwk", keyPair.privateKey)) as JsonWebKey;
    const kid = "77777777-7777-4777-8777-777777777777";
    const privateJwk = parseEs256PrivateJwk(
      JSON.stringify({ kty: "EC", crv: "P-256", kid, x: jwk.x, y: jwk.y, d: jwk.d })
    );
    expect(privateJwk).not.toBeNull();

    const claims = buildTerminalJwtClaims({
      supabaseUrl: "https://example.supabase.co",
      storeId: STORE_ID,
      identity,
      nowSeconds: NOW
    })!;
    const token = await signJwtEs256(claims, privateJwk!);
    const [headerSegment, payloadSegment, signatureSegment] = token.split(".");
    expect(decodeSegment(headerSegment)).toEqual({ alg: "ES256", typ: "JWT", kid });
    expect(decodeSegment(payloadSegment)).toMatchObject({ sub: MEMBER_ID, role: "authenticated" });

    const signature = Uint8Array.from(
      atob(signatureSegment.replace(/-/g, "+").replace(/_/g, "/")),
      (char) => char.charCodeAt(0)
    );
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      keyPair.publicKey,
      signature,
      new TextEncoder().encode(`${headerSegment}.${payloadSegment}`)
    );
    expect(valid).toBe(true);
  });

  it("signs HS256 for the legacy-secret path, with optional kid", async () => {
    const claims = buildTerminalJwtClaims({
      supabaseUrl: "https://example.supabase.co",
      storeId: STORE_ID,
      identity: { ...identity, memberRole: "manager" },
      nowSeconds: NOW
    })!;
    const token = await signJwtHs256(claims, "test-secret", "legacy-kid");
    const [headerSegment, payloadSegment] = token.split(".");
    expect(decodeSegment(headerSegment)).toEqual({ alg: "HS256", typ: "JWT", kid: "legacy-kid" });
    expect(decodeSegment(payloadSegment)).toMatchObject({ staff_role: "manager" });
  });

  it("rejects malformed signing-key secrets", () => {
    expect(parseEs256PrivateJwk(undefined)).toBeNull();
    expect(parseEs256PrivateJwk("not json")).toBeNull();
    expect(parseEs256PrivateJwk(JSON.stringify({ kty: "RSA", crv: "P-256" }))).toBeNull();
    expect(
      parseEs256PrivateJwk(
        JSON.stringify({ kty: "EC", crv: "P-256", kid: "not-a-uuid", x: "a", y: "b", d: "c" })
      )
    ).toBeNull();
  });

  it("resolves signing config: ES256 wins, HS256 fallback, gate otherwise", () => {
    expect(resolveSigningConfig({})).toEqual({ kind: "not_configured" });
    expect(resolveSigningConfig({ TERMINAL_JWT_SIGNING_KEY: "junk" })).toEqual({ kind: "invalid" });
    expect(resolveSigningConfig({ SUPABASE_JWT_SECRET: "legacy" })).toMatchObject({
      kind: "hs256",
      secret: "legacy"
    });
    expect(
      resolveSigningConfig({ TERMINAL_JWT_HS256_SECRET: "new", SUPABASE_JWT_SECRET: "legacy" })
    ).toMatchObject({ kind: "hs256", secret: "new" });
  });
});

describe("mint endpoint CORS + apikey comparison", () => {
  it("emits CORS only for allowlisted origins", () => {
    const allowed = "https://pos.example.com, https://preview.example.com";
    expect(corsHeadersFor("https://pos.example.com", allowed)["Access-Control-Allow-Origin"]).toBe(
      "https://pos.example.com"
    );
    expect(
      corsHeadersFor("https://evil.example.com", allowed)["Access-Control-Allow-Origin"]
    ).toBeUndefined();
    expect(corsHeadersFor("https://pos.example.com", undefined)["Access-Control-Allow-Origin"]).toBeUndefined();
    expect(corsHeadersFor(null, allowed)["Access-Control-Allow-Origin"]).toBeUndefined();
  });

  it("compares API keys without early-exit equality", () => {
    expect(timingSafeEqual("sb_publishable_x", "sb_publishable_x")).toBe(true);
    expect(timingSafeEqual("sb_publishable_x", "sb_publishable_y")).toBe(false);
    expect(timingSafeEqual("short", "longer-key")).toBe(false);
  });
});

describe("realtime payload parsing", () => {
  it("builds store/branch topics matching the migration", () => {
    expect(posStoreTopic(STORE_ID)).toBe(`pos:store:${STORE_ID}`);
    expect(posBranchTopic(BRANCH_ID)).toBe(`pos:branch:${BRANCH_ID}`);
  });

  it("maps tables to refresh scopes for own store/branch only", () => {
    const base = { operation: "UPDATE", store_id: STORE_ID, branch_id: BRANCH_ID, row_id: "x" };
    expect(parsePosChangePayload({ ...base, table: "open_orders" }, STORE_ID, BRANCH_ID)).toBe("open_orders");
    expect(parsePosChangePayload({ ...base, table: "branch_inventory" }, STORE_ID, BRANCH_ID)).toBe("catalog");
    expect(parsePosChangePayload({ ...base, table: "cash_shifts" }, STORE_ID, BRANCH_ID)).toBe("cash_shifts");
    // Products are store-scoped: branch_id is null in the payload.
    expect(
      parsePosChangePayload(
        { table: "products", operation: "UPDATE", store_id: STORE_ID, branch_id: null, row_id: "p" },
        STORE_ID,
        BRANCH_ID
      )
    ).toBe("catalog");
    // Foreign store/branch, unknown table, and junk are ignored.
    expect(
      parsePosChangePayload({ ...base, table: "open_orders", store_id: OTHER_BRANCH_ID }, STORE_ID, BRANCH_ID)
    ).toBeNull();
    expect(
      parsePosChangePayload({ ...base, table: "open_orders", branch_id: OTHER_BRANCH_ID }, STORE_ID, BRANCH_ID)
    ).toBeNull();
    expect(parsePosChangePayload({ ...base, table: "transactions" }, STORE_ID, BRANCH_ID)).toBeNull();
    expect(parsePosChangePayload(null, STORE_ID, BRANCH_ID)).toBeNull();
    expect(parsePosChangePayload("pos_change", STORE_ID, BRANCH_ID)).toBeNull();
  });
});

describe("refresh / retry / polling decisions", () => {
  it("refreshes two minutes before JWT expiry, floored at 30s", () => {
    const now = NOW * 1000;
    expect(jwtRefreshDelayMs(new Date(now + 20 * 60_000).toISOString(), now)).toBe(18 * 60_000);
    expect(jwtRefreshDelayMs(new Date(now + 60_000).toISOString(), now)).toBe(30_000);
    expect(jwtRefreshDelayMs("not-a-date", now)).toBe(30_000);
  });

  it("retries setup gates slowly and errors with capped backoff", () => {
    expect(mintRetryDelayMs(0, "not_configured")).toBe(120_000);
    expect(mintRetryDelayMs(0, "error")).toBe(5_000);
    expect(mintRetryDelayMs(3, "error")).toBe(40_000);
    expect(mintRetryDelayMs(10, "error")).toBe(60_000);
  });

  it("relaxes polling only while live", () => {
    expect(pollingIntervalMs(5000, 30000, "live")).toBe(30000);
    expect(pollingIntervalMs(5000, 30000, "polling")).toBe(5000);
    expect(pollingIntervalMs(5000, 30000, "connecting")).toBe(5000);
  });
});

describe("wiring guards", () => {
  const sources = {
    ...import.meta.glob<string>("./terminalRealtime.ts", { query: "?raw", import: "default", eager: true }),
    ...import.meta.glob<string>("../App.tsx", { query: "?raw", import: "default", eager: true }),
    ...import.meta.glob<string>("../components/OpenOrdersPanel.tsx", {
      query: "?raw",
      import: "default",
      eager: true
    }),
    ...import.meta.glob<string>("../../supabase/migrations/20261220000000_terminal_jwt_realtime.sql", {
      query: "?raw",
      import: "default",
      eager: true
    }),
    ...import.meta.glob<string>("../../supabase/functions/mint-terminal-session/index.ts", {
      query: "?raw",
      import: "default",
      eager: true
    }),
    ...import.meta.glob<string>("../../supabase/config.toml", {
      query: "?raw",
      import: "default",
      eager: true
    })
  };
  const read = (path: string) => {
    const source = sources[path];
    if (!source) throw new Error(`missing source fixture: ${path}`);
    return source;
  };

  it("frontend never contains signing secrets and falls back to polling", () => {
    const service = read("./terminalRealtime.ts");
    expect(service).not.toContain("TERMINAL_JWT_SIGNING_KEY");
    expect(service).not.toContain("SUPABASE_JWT_SECRET");
    expect(service).not.toContain("service_role");
    expect(service).toContain("not_configured");
    expect(service).toContain("private: true");
    expect(service).toContain("setAuth");
  });

  it("migration grants no base-table access and broadcasts minimal payloads", () => {
    const migration = read("../../supabase/migrations/20261220000000_terminal_jwt_realtime.sql");
    expect(migration).not.toMatch(/grant select on public\.(products|open_orders|cash_shifts|branch_inventory)/i);
    expect(migration).not.toMatch(/create policy[^;]*on public\.(products|open_orders)/i);
    expect(migration).toContain("realtime.send(");
    expect(migration).toContain("private => true");
    expect(migration).toContain("pos realtime broadcast read");
    expect(migration).toContain("to service_role");
  });

  it("edge function authorizes apikey + session and gates when unconfigured", () => {
    const fn = read("../../supabase/functions/mint-terminal-session/index.ts");
    expect(fn).toContain("get_terminal_session_identity");
    expect(fn).toContain("terminal_jwt_not_configured");
    expect(fn).toContain("invalid_session");
    const config = read("../../supabase/config.toml");
    expect(config).toContain("[functions.mint-terminal-session]");
    expect(config).toContain("verify_jwt = false");
  });

  it("app relaxes polling only in live mode and shows Live/Polling", () => {
    const app = read("../App.tsx");
    expect(app).toContain("pollingIntervalMs(20000, 60000, realtimeMode)");
    expect(app).toContain("pollingIntervalMs(10000, 30000, realtimeMode)");
    expect(app).toContain('t("common.live")');
    expect(app).toContain('t("common.polling")');
    const orders = read("../components/OpenOrdersPanel.tsx");
    expect(orders).toContain("pollingIntervalMs(5000, 30000, realtimeMode)");
  });
});
