# NexaMint POS

Offline-capable, multi-tenant POS for Myanmar retail shops: mini marts, clothes shops, car-accessories shops, cosmetics, hardware, and general retail.

## Supported Retail Release

- React + TypeScript + Vite PWA with phone, tablet, and desktop layouts.
- Per-store preset, counters, products, prices, costs, stock, barcode/QR codes, and low-stock thresholds.
- Manual sale, fast hardware-scanner input, camera scanning, continuous scan mode, cart, cash/KBZPay/WavePay/bank confirmation, and receipt printing.
- Exact-cash default plus quick tender/change options, browser receipts, and an ESC/POS WebSerial printing path.
- Named cashier and manager PINs, registered terminal devices, expiring cashier sessions, and cash-shift open/close reconciliation.
- Manager-only discounts and receipt-based returns with quantity limits, optional restock, refund receipt, and cash-shift reconciliation.
- Owner-only catalog, stock, reports, counters, and staff management; platform-only client provisioning, activation, and paid module assignment.
- IndexedDB-first sales queue for offline selling. Server sync validates the terminal, store, products, prices, costs, stock, shift, and idempotency.
- Supabase RLS and store-scoped RPCs designed to keep every shop's products, sales, staff, and reports isolated.

## Release Boundary

New retail products use one dependable `simple` stock model. Branches use a shared store catalog with branch-scoped stock, staff, terminals, shifts, sales, and transfers when the Multi-branch module is licensed. Variants, batches, expiry, serial/warranty, loyalty, suppliers, promotions, and companion scanning remain planned data-model work; they are not issued as active shop workflows. KBZPay and WavePay are manual cashier confirmations until merchant APIs are connected. Physical camera/scanner and printer compatibility must be tested on the actual devices a shop will use.

## Run Locally

```bash
npm install
npm run dev
```

## Supabase

Copy `.env.example` to `.env.local` and add the project URL plus publishable key.

```bash
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=your-publishable-key
```

Apply every file in `supabase/migrations` in filename order after creating the Supabase project. The latest migrations add protected terminal sessions, named staff PINs, cash shifts, trusted server-side sale calculation, manager returns, branch-scoped inventory and access, and a final rule that rejects any sale not submitted by a registered staff terminal with an open shift.
The frontend intentionally does not use any service role key.

For production setup, follow [docs/supabase-production-setup.md](docs/supabase-production-setup.md), then complete [docs/launch-readiness.md](docs/launch-readiness.md) before a shop goes live. Auth identities, terminal JWTs, and Realtime setup are documented in [docs/auth-model.md](docs/auth-model.md).
After Supabase is configured, `npm run smoke:supabase` verifies the backend grants/RLS and can optionally run a full provisioning + sale sync smoke test.

## Local Demo Mode (explicit opt-in, fail-closed otherwise)

Demo mode is **off by default**. If `VITE_SUPABASE_URL` / `VITE_SUPABASE_PUBLISHABLE_KEY` are missing and demo mode was not explicitly requested, the app shows a setup-error screen instead of silently falling back to local demo data — a misconfigured deployment must look broken, not "working" with demo shops.

To run the local demo, set this in `.env.local` (and leave the Supabase vars unset), then restart the dev server:

```bash
VITE_DEMO_MODE=true
```

In demo mode the lock screen shows the demo PINs for the seeded demo shops and platform admin. Demo data and PINs are loaded only in this mode and are compiled out of normal production builds. They are not production credentials, must never be reused for a real shop, and `VITE_DEMO_MODE` must never be set on a deployed shop environment. If Supabase is configured, the demo flag is ignored.

From the owner admin screen:

- `Refresh` loads provisioned clients from Supabase when configured.
- Module toggles update the local client and, for provisioned clients, push to `platform_clients.modules` and `store_modules`.
- Activate/deactivate updates the local client and, for provisioned clients, pushes to `platform_clients.is_active`.
- Inactive or expired-trial clients cannot open a terminal or mutate shop configuration; only the platform workspace can reactivate them.
- On a new device, a provisioned client owner signs in once to register that terminal. Afterwards cashiers open the terminal with only a named staff PIN; the browser receives an expiring, cashier-only session instead of retaining owner access.
- Supabase owner-admin accounts can sign in from the lock screen when their Auth `app_metadata.role` is `super_admin`.
- Client owners can read their enabled modules, but only the owner-admin account can change paid module access in Supabase.
- Platform and shop-owner workspaces do not complete sales. A sale is completed only in a cashier/manager terminal after that staff member has opened a cash shift.

## Production Provisioning Shape

The local owner admin can save client drafts immediately. When Supabase is configured and the owner admin is authenticated with `app_metadata.role = "super_admin"`, the `create-platform-client` Edge Function can provision:

- Supabase Auth owner user
- Store row
- Store owner/member row
- Platform client row
- Store preset settings
- Enabled store modules
- Default counters from the selected preset
- An initial named `Cashier 01` profile from the supplied cashier PIN

The Edge Function uses Supabase's injected server key only inside its runtime. Do not put any secret or service-role key in frontend env files.

After provisioning, the shop owner opens **Team** and creates at least one manager PIN, then creates individual cashier PINs. Cashier and manager sales use `public.record_offline_transaction(jsonb, text)` so queued IndexedDB sales become real Supabase `transactions`, `transaction_items`, `payments`, and `offline_sync_events` rows. A shop-owner browser session cannot sync or create a sale directly; catalog and stock-management changes still require that owner session. Cashier sessions deliberately keep no unit-cost or profit data in browser state; the server calculates those values when it syncs the queued sale.
