# NexaMint POS Auth Model

How owner, manager, and cashier identities work, why cashiers use PINs on
registered terminals instead of email/password, and how the short-lived
terminal JWT + Realtime Broadcast layer (Phases B/C) is set up and rolled
back. This document is the source of truth for auth; older specs describe
earlier session behavior.

## Identities

| Identity | Credential | Server proof | Scope |
| --- | --- | --- | --- |
| Platform admin | Supabase Auth email/password, `app_metadata.role = super_admin` | Supabase Auth JWT | Provision shops (`create-platform-client` Edge Function) |
| Shop owner | Supabase Auth email/password | Supabase Auth JWT + `get_current_platform_client` / `app.can_access_store` | Own store(s): catalog with cost, reports, finances, staff, branches, terminals |
| Manager | Staff PIN on a registered terminal | `verify_cashier_pin` → terminal session token | Own branch: sell, returns, cash-drawer payouts, shifts |
| Cashier | Staff PIN on a registered terminal | `verify_cashier_pin` → terminal session token | Own branch: sell, held orders, own shift |
| Terminal device | Device token issued by owner registration | `cashier_terminal_devices.token_hash` | One store + one branch; identifies the till, not the person |
| Terminal JWT | Minted by `mint-terminal-session` from a valid terminal session | Project signing key (ES256 preferred) | 20 min, Realtime Broadcast join only (see below) |

Cashier/manager staff profiles live in `store_members` with `user_id = null`
and a bcrypt PIN hash. They are **not** Supabase Auth users.

## Why not cashier email/password?

- **Till speed.** A shared till changes hands mid-shift. A 4–6 digit PIN on
  an already-registered terminal takes seconds; typing an email + password
  on a touchscreen during a queue does not.
- **Shared-device reality.** Email/password sessions persist in the browser
  and invite one shared "shop login" that everyone uses, destroying
  per-cashier accountability. PIN + device binding gives both: the device
  proves *which till*, the PIN proves *who*.
- **Turnover.** Staff join/leave often. Deactivating a staff profile or
  revoking a device is one owner action; there is no personal email account
  to recover, reset, or chase.
- **Industry pattern.** Square, Toast, and Lightspeed-style POS systems all
  use employee PIN/passcode sign-in on shared terminals, with manager PIN
  override for sensitive actions. NexaMint follows the same shape: cashier
  PIN for selling, manager PIN for returns/payouts, owner account only for
  back-office work.
- **Blast radius.** A leaked cashier PIN only works on a registered
  terminal of that branch, is rate-limited (5 failures → 5-minute device
  lockout), and cannot reach cost prices, reports, or settings. A leaked
  owner password reaches everything, so it is used rarely and never shared
  with the till.

## Terminal session lifecycle

1. Owner registers the terminal once (branch-bound device token, stored in
   `localStorage`; only its SHA-256 hash is in the database).
2. Cashier enters PIN → `verify_cashier_pin` checks device, branch
   assignment, staff active, shop active/trial, and PIN hash; failed
   attempts increment a counter and lock the device for 5 minutes after 5
   failures. Success issues a 32-random-byte session token (hash stored),
   valid **12 hours**, bound to store + branch + device + staff member.
   A new PIN login on the same device revokes the previous session.
3. The session is persisted in `localStorage` (Phase A) so refresh/browser
   restart does not log the cashier out mid-shift. Tradeoff, accepted
   explicitly: any XSS on this origin could read it. Exposure is bounded —
   cashier-only, device/branch-bound, 12h expiry, owner-revocable, PIN
   never stored. The owner session is never persisted by this mechanism.
4. **Lock** (button or 20-minute idle): session retained with branch/shift
   context; reopening requires the *same* cashier's PIN. A different
   cashier is told to log out first. **Logout** clears the session so
   another cashier can sign in. Refresh while locked stays on the PIN
   screen; refresh while unlocked and recently active goes straight in.
5. **Revocation:** owner revokes the device (or deactivates staff / removes
   branch assignment) → every terminal RPC re-validates via
   `app.cashier_terminal_identity`, so the next RPC fails, the app clears
   the session with a notice, JWT mint/refresh fails, and new Realtime
   joins are denied. An already-joined Realtime channel can keep receiving
   minimal broadcast payloads until its JWT expires (≤20 min) or a refreshed
   JWT is presented — see token-theft analysis below.

## Terminal JWT (Phase B)

Purpose: Realtime private channels require a Supabase-verifiable JWT.
Cashiers have none, so the `mint-terminal-session` Edge Function exchanges a
valid terminal session token for a short-lived JWT. It never accepts a PIN;
PIN verification and lockout stay solely in `verify_cashier_pin`.

- Endpoint: `POST /functions/v1/mint-terminal-session`, `verify_jwt = false`
  (cashiers have no Auth session). The function authorizes in code:
  publishable `apikey` header must match the project, CORS is the
  `ALLOWED_ORIGIN` allowlist (same as `create-platform-client`), and the
  session token is re-validated server-side by
  `public.get_terminal_session_identity` (**service_role only**), which
  reuses `app.cashier_terminal_identity` — device, staff, branch, shop,
  expiry, and revocation are all re-checked on every mint/refresh.
- Claims (built in code, never from the request body):

  | Claim | Value |
  | --- | --- |
  | `iss` | `<project>/auth/v1` |
  | `aud` / `role` | `authenticated` (never `service_role`) |
  | `sub` / `staff_id` | `store_members.id` (uuid, **not** an `auth.users` id) |
  | `store_id`, `branch_id`, `terminal_id` | From the server-side session identity |
  | `staff_role` | `cashier` or `manager` |
  | `terminal_session_id` | Session row id |
  | `pos_terminal` | `true` |
  | `iat` / `exp` | 20-minute TTL, capped at the terminal session's expiry |

  Because cashier profiles have `user_id = null`, `auth.uid()` (= `sub`)
  can never match `stores.owner_user_id` or `store_members.user_id`, so
  owner policies (`app.can_access_store`, `app.can_manage_store_staff`)
  stay false for terminal JWTs. No `app_metadata` is set, so
  `app.is_platform_admin()` stays false.
- Refresh: frontend mints after PIN login/session restore, stores the JWT
  **in memory only**, calls `supabase.realtime.setAuth(jwt)`, and refreshes
  2 minutes before expiry using the session token (no PIN). Minting happens
  only while the terminal is unlocked; lock/logout tears down channels and
  clears the Realtime auth token, so a locked till holds no live JWT.
  Refresh after device revocation fails (`invalid_session`) → channels are
  torn down and the session-ended flow runs.
- Signing key: **only** in the Edge Function environment.
  - Preferred: `TERMINAL_JWT_SIGNING_KEY` = private ES256 JWK generated by
    the owner, imported into the dashboard as a standby signing key, then
    rotated to active (Supabase's documented "mint your own JWTs" path).
    The `kid` in the JWK must match the imported key.
  - Legacy fallback: `TERMINAL_JWT_HS256_SECRET` (or `SUPABASE_JWT_SECRET`)
    = the legacy HS256 JWT secret, only while the project is still on the
    legacy system. Optional `TERMINAL_JWT_KID` if the secret was migrated
    into the signing-keys system as a shared-secret key.
  - Neither set → the function returns `501 terminal_jwt_not_configured`
    and the frontend stays in polling mode. Deploying the frontend and
    function before the dashboard steps is safe (dual-run).

### Signing-key risk, honestly

Whichever key the function holds is the project's JWT signing key: anyone
who extracts it can forge any JWT (including owner or `service_role`)
offline until the key is revoked. That is inherent to Supabase's
mint-your-own-JWT design and is why the key must exist in exactly two
places: Supabase itself and this function's secret store. Never in git,
never in a `VITE_*` variable, never in chat/screenshots, never on a till.
Mitigations in place: claims are constrained in code (the function cannot
be talked into minting other roles/stores), every mint is gated by a valid
terminal session, tokens live 20 minutes, and rotation/revocation is a
dashboard action (below). Note the function already receives the project's
secret key via injected env, so its compromise was already critical; the
signing key mainly adds *offline, unaudited* forgery until revoked — treat
any suspected leak as a key-revocation incident, not just a redeploy.

Alternatives considered: shadow Supabase Auth users per staff member
(rejected: auth-user lifecycle/email uniqueness complexity, and a manager
shadow user risks colliding with `user_id`-based owner checks); third-party
auth issuer (rejected: extra infrastructure/dashboard registration for a
single-project POS); Postgres Changes on base tables (rejected: cost leak,
below).

## Realtime (Phase C)

Private Broadcast, minimal payload — **not** Postgres Changes on base
tables. `products.cost` and `open_orders.items[].unitCost` are deliberately
stripped by the terminal RPCs; a SELECT policy for terminal JWTs would let
any cashier read cost through the Data API and would put full rows into
realtime payloads. `cash_shifts` likewise carries expected/counted cash.
So the migration grants **no** new base-table access:

- Triggers on `open_orders`, `products`, `branch_inventory`, `cash_shifts`
  call `realtime.send(...)` with payload
  `{table, operation, store_id, branch_id, row_id}` only — no amounts,
  names, cost, or items. Trigger failures are swallowed so a sale/hold/
  shift write can never break because of Realtime; polling covers misses.
- Topics: `pos:store:<store_id>` (products, shared catalog) and
  `pos:branch:<branch_id>` (held orders, branch stock, shifts).
  `transactions` are not broadcast: sales already surface via stock/shift
  changes, and owner reports keep their poll.
- Join authorization is a SELECT policy on `realtime.messages`
  (`extension = 'broadcast'`, topic checked by
  `app.pos_realtime_topic_allowed`): terminal JWTs must match store/branch
  claims **and** still have active staff + device + branch assignment in
  the database at join time; owner JWTs must pass `app.can_access_store`
  for the topic's store. `anon` gets nothing. There is no INSERT policy:
  clients can never broadcast, only database triggers send.
- The client treats every event as "refresh now" and re-fetches through the
  existing RPCs (payload is never trusted as state; store/branch are
  re-validated client-side too). Events are coalesced per scope.
- Polling remains the safety net and relaxes only while Live: held orders
  5s → 30s, held badge 10s → 30s, catalog 20s → 60s, shifts 15s → 30s.
  Header shows **Live** (တိုက်ရိုက်) vs **Polling** (ပုံမှန် sync).
  Channel errors, mint failures, and socket drops all fall back to polling
  with backoff retry.

### Token theft / revocation latency

- Stolen terminal session token (localStorage/XSS): attacker can call
  terminal RPCs as that cashier on that branch until expiry (≤12h) or
  revocation — same exposure as before Phase B. The JWT adds only
  minimal-payload broadcast joins for that store/branch; it does not unlock
  owner tables (owner policies false, no base-table grants added).
- Stolen JWT alone: ≤20 min of broadcast joins for one branch; cannot call
  terminal RPCs (they need the session token), cannot mint a new JWT,
  cannot read base tables beyond what `authenticated` + existing policies
  allow a non-owner (effectively shop presets only).
- Revocation latency: RPCs and mint/refresh fail immediately; new channel
  joins fail immediately (DB re-check); an already-joined channel may
  receive minimal payloads until JWT expiry (≤20 min) or next refresh
  presentation. Payloads contain no money/customer data, so this window is
  accepted; shortening TTL trades mint traffic for a smaller window.

## Setup (dashboard steps, in order)

Frontend and code can ship first: everything below is gated, and the POS
keeps polling until the last step. Take a manual backup/export first
(Free plan, no PITR).

1. **Preflight (read-only):** run `supabase/tests/terminal_realtime_preflight.sql`
   in the SQL editor. Confirm required objects exist, trigger count is 0,
   and there is **no pre-existing permissive SELECT policy** on
   `realtime.messages` (e.g. `using (true)`) — permissive policies are
   OR-ed and would defeat topic scoping.
2. **Migration:** paste `supabase/migrations/20261220000000_terminal_jwt_realtime.sql`
   into the SQL editor and run it. Then run
   `supabase/tests/terminal_realtime_test.sql` — expect `ALL PASSED`
   (rollback-wrapped, leaves no data).
3. **Signing key (ES256, preferred):**
   a. On your own computer: `supabase gen signing-key --algorithm ES256`
      (Supabase CLI). Save the private JWK JSON in a password manager /
      offline backup. Never commit it or paste it into chat.
   b. Dashboard → project **NexaMint-POS** → **Settings → JWT Keys**.
      If a **Migrate JWT secret** button is shown, click it (imports the
      legacy secret, creates a standby ES256 key) and wait ~5 minutes.
   c. If a standby key already exists that is not yours: its **⋮** menu →
      **Move to previously used** (frees the standby slot; do not revoke
      anything yet).
   d. **Create standby key → Import an existing key** → paste the private
      JWK JSON (single object, not an array) → create.
   e. Wait at least 5 minutes (key-state throttle); 20 minutes if you can
      (discovery-cache propagation). Then **Rotate keys**: your imported
      key becomes current, the old key becomes previously used and stays
      trusted, so nobody is signed out. New owner tokens are now signed by
      your key — that is expected.
   f. Do **not** revoke the old/legacy key yet. After Live mode is verified
      and at least ~1h15m has passed, revocation is optional cleanup;
      revoking the legacy secret first requires disabling the legacy
      `anon`/`service_role` API keys. When in doubt, leave it previously
      used — rollback stays one rotation away.
   - Legacy alternative (only if still on the legacy JWT secret and you
     want zero key changes): skip 3a–3e and set the HS256 secret in step 4
     instead. ES256 is the recommended end state.
4. **Edge Function secrets:** Dashboard → **Edge Functions → Secrets**.
   Confirm `ALLOWED_ORIGIN` includes `https://pos.threepoints.tech`.
   Add `TERMINAL_JWT_SIGNING_KEY` = the same private JWK JSON (one line).
   (Legacy path: `TERMINAL_JWT_HS256_SECRET` = JWT secret from
   Settings → JWT Keys; add `TERMINAL_JWT_KID` only if that secret was
   migrated into the signing-keys system and shows a kid.)
5. **Deploy the function:** `supabase functions deploy mint-terminal-session`
   from the repo (config.toml sets `verify_jwt = false`), or Dashboard →
   Edge Functions → deploy new function named exactly
   `mint-terminal-session` with both `index.ts` and `lib.ts`, and turn
   **Verify JWT off** in its settings. `create-platform-client` is
   unchanged (Verify JWT stays on).
6. **Verify:** hard-refresh the POS, sign in with a cashier PIN — header
   should switch Polling → Live within seconds (mint retry is up to
   2 minutes if the terminal was already open during setup). Owner login,
   cashier PIN, a test sale, and a held order must all still work. Then
   Dashboard → **Realtime → Settings** → turn **Allow public access** off
   (enforces private channels project-wide; this app uses only private
   channels).

### Two-device realtime test (after setup)

1. Phone: cashier PIN sign-in (branch A). Laptop: owner sign-in, same
   branch selected. Both headers show Live.
2. Phone: hold an order → laptop Held orders/badge updates within ~1–2s
   (not the 30s relaxed poll). Laptop: cancel/complete it → phone updates.
3. Laptop: change a product price/stock → phone Sell grid updates in ~1–2s.
4. Phone: open/close cash shift → laptop Cash shifts updates in ~1–2s.
5. Lock the phone terminal → reopen with same PIN → Live returns; wrong
   cashier PIN still rejected. Airplane-mode the phone for a minute →
   Polling, sales still queue; reconnect → Live returns and data catches up.
6. Owner revokes the phone's terminal device → phone's next action/refresh
   ends the session with a notice; it cannot rejoin Live.

## Rollback (each layer independent; polling covers every gap)

- **Frontend:** redeploy the previous Vercel production deployment.
- **Realtime/migration:** run `supabase/tests/terminal_realtime_rollback.sql`
  (drops triggers, policy, helper, identity RPC). Clients fall back to
  polling automatically.
- **Mint function:** delete the `mint-terminal-session` function or its
  `TERMINAL_JWT_*` secrets → mint returns not-configured → polling.
- **Signing key:** Settings → JWT Keys → move the old key to standby →
  **Rotate keys** back. Owner sessions keep working throughout. If the
  private key may have leaked: rotate to a fresh dashboard-generated key,
  then **revoke** the imported key immediately (accepting that terminal
  JWTs die at once and owner access tokens signed by it are rejected —
  owners sign in again), and delete the function secret.
