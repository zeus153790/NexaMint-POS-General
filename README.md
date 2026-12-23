# NexaMint POS — General Retail

Offline-capable, multi-tenant point of sale for Myanmar general-retail shops:
mini marts and convenience stores (G&G / 7-Eleven style), local markets,
clothes, cosmetics, hardware, and car-accessories shops. Burmese-first cashier
UI with an English toggle, built for real tills: fast scanning, held orders,
cash shifts, and sales that keep working when the internet does not.

Production: https://pos.threepoints.tech

## Highlights

- **Burmese + English UI** — full cashier and owner panels in မြန်မာ (default)
  or English, responsive on phone, tablet, and desktop.
- **Fast selling** — product grid with search, hardware barcode scanner
  (keyboard wedge), camera scanning with continuous mode and a per-device
  same-item scan cooldown (Off / 0.8s / 1.2s / 2s) so holding an item in
  front of the camera never adds it twice.
- **Payments** — cash with quick tender/change, split payments across
  methods, KBZPay / WavePay / bank manual confirmation, whole-kyat rounding
  with the adjustment shown on the receipt.
- **Held orders** — queue an order on one device, resume and check out on
  another; server-wins conflict handling, no ghost orders.
- **Real-time sync** — private Supabase Broadcast channels scoped by a
  server-minted terminal JWT (store / branch / terminal / staff claims):
  held orders, catalog, stock, and shifts update in ~1–2 seconds, with a
  Live/Polling indicator and polling fallback. Payloads are minimal change
  signals only; data is re-fetched through authorized RPCs, so cost prices
  never leak to terminals.
- **Offline-first** — sales queue in IndexedDB and sync with idempotency
  keys; late sync after a shift closes is accepted and flagged, never lost;
  permanently failing sales go to a dead-letter list a manager can retry or
  discard. Returns are idempotent too — a retap never double-refunds.
- **Cash shifts** — open/close reconciliation per terminal and staff member,
  drawer payouts, expected-vs-counted cash.
- **Receipts** — browser printing (58/80mm), ESC/POS WebSerial path, and
  reprint of the last sale marked REPRINT COPY.
- **Catalog** — products, prices, costs, branch-scoped stock, barcode/QR,
  low-stock thresholds, CSV import (preview, per-row errors, Myanmar
  numerals) and export.
- **Trust & visibility** — owner Activity log (price, PIN, role, terminal,
  and return events), client error beacon, duplicate-PIN and weak-PIN
  rejection, PIN lockout with owner unlock.
- **Multi-branch** — shared store catalog with branch-scoped stock, staff,
  terminals, shifts, sales, and transfers when the module is licensed.

## Auth model

- **Owner / manager:** email + password (Supabase Auth).
- **Cashier:** registered terminal device (bound to shop + branch, approved
  by the owner) + individual employee PIN — the Square/Toast pattern. No
  cashier email accounts: PINs are faster at the till, individually
  accountable, and easy to revoke when staff leave.
- Sessions survive page refresh and browser restart; **Lock** requires the
  same cashier's PIN to reopen, **Logout** ends the session, 20 minutes idle
  auto-locks. Owner revocation of a terminal ends its session immediately.
- Cashier terminals never receive unit-cost or profit data; the server
  calculates money in security-definer RPCs with row-level security keeping
  every shop's data isolated.

Details: [docs/auth-model.md](docs/auth-model.md).

## Stack

React 19 + TypeScript + Vite PWA (installable, offline shell), Zustand,
Supabase (Postgres, Auth, RLS, RPCs, Realtime Broadcast, Edge Functions),
deployed on Vercel. Merges to `main` auto-deploy to production; CI runs the
test suite, production build, and dependency audit. A prepared workflow
(`docs/ci-workflow-s4.yml`, applied via the GitHub web UI) adds the
demo-absence check, migration replay, and a weekly audit.

## Run locally

```bash
npm install
npm run dev
```

Copy `.env.example` to `.env.local` and add the Supabase project URL plus
publishable key:

```bash
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=your-publishable-key
```

The frontend never uses a service-role key. Apply every file in
`supabase/migrations` in filename order to a new Supabase project, deploy the
Edge Functions in `supabase/functions`, and follow
[docs/supabase-production-setup.md](docs/supabase-production-setup.md), then
[docs/launch-readiness.md](docs/launch-readiness.md) before a shop goes live.
`npm run smoke:supabase` verifies backend grants/RLS.

Tests: `npm test` (Vitest). Build: `npm run build`.

## Demo mode (explicit opt-in, fail-closed otherwise)

Demo mode is **off by default**. If the Supabase env vars are missing and
demo mode was not explicitly requested, the app shows a setup-error screen
instead of silently falling back to demo data — a misconfigured deployment
must look broken, not "working" with demo shops.

To run the local demo, set this in `.env.local` (and leave the Supabase vars
unset), then restart the dev server:

```bash
VITE_DEMO_MODE=true
```

Demo data and PINs load only in this mode and are compiled out of production
builds (CI verifies their absence). They are not production credentials, must
never be reused for a real shop, and `VITE_DEMO_MODE` must never be set on a
deployed shop environment. If Supabase is configured, the demo flag is
ignored.

## Provisioning shape

The platform owner provisions a shop (Auth owner user, store, membership,
preset, modules, counters, initial cashier profile) through the
`create-platform-client` Edge Function; the shop owner then creates manager
and cashier PINs and registers terminals. Platform and shop-owner workspaces
do not complete sales — a sale completes only in a cashier/manager terminal
with an open cash shift, via `public.record_offline_transaction(jsonb, text)`.

## Release boundary

New retail products use one dependable `simple` stock model. Variants,
batches, expiry, serial/warranty, loyalty, promotions, and companion
scanning are planned data-model work, not active shop workflows yet. KBZPay
and WavePay are manual cashier confirmations until merchant APIs are
connected. Camera/scanner and printer compatibility must be tested on the
actual devices a shop will use.

## Docs

- [docs/auth-model.md](docs/auth-model.md) — identities, terminal JWT, Realtime
- [docs/observability.md](docs/observability.md) — error beacon, uptime setup
- [docs/supabase-production-setup.md](docs/supabase-production-setup.md)
- [docs/launch-readiness.md](docs/launch-readiness.md)
- [docs/legacy-negative-money-constraints.md](docs/legacy-negative-money-constraints.md)
- Specs for sessions, cash shifts, order queue, permissions, financials, and
  the upgrade roadmap live alongside them in `docs/`.
