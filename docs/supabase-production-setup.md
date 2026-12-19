# NexaMint POS Supabase Production Setup

Use this checklist when connecting NexaMint POS to a real Supabase project. Complete every migration before registering a shop terminal: the newest migrations enforce named staff terminals, open cash shifts, manager-controlled refunds, tenant-isolated sales, and owner-only store configuration changes.

## 1. Create Project And Env

Create a Supabase project, then copy the project URL and publishable key into `.env.local`.

```bash
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=your-publishable-key
```

Do not put the service role key in any frontend `.env` file.

## 2. Apply Database Migration

Apply all files in `supabase/migrations` in filename order. With the CLI linked to the project, use:

```bash
npx supabase db push
```

The migrations create:

- Tenant/store tables with RLS.
- Platform client tables for Zeus owner admin.
- Shop presets, module toggles, counters, products, transactions, payments, printer settings, and offline sync events.
- Protected terminal device/session tables, hashed per-staff PINs, cashier/manager roles, and guarded inventory/sale RPCs.
- Cash shifts, return receipts, stock restoration for eligible returns, and server-side cash reconciliation.
- `public.record_offline_transaction(jsonb, text)` so offline sales sync into real sales tables with server-trusted product prices and costs, line-level discount allocation, terminal identity, and a verified open shift.

Do not apply only `0001_general_pos_core.sql`. The later security migrations are required. In particular, `20261002000000_harden_store_configuration.sql` locks configuration tables down to store-scoped RPCs and adds validated owner-managed counters.

## 3. Deploy Edge Function

Deploy `supabase/functions/create-platform-client`.

Hosted Supabase automatically injects `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEYS`, and `SUPABASE_SECRET_KEYS` into Edge Functions. Do **not** try to add any `SUPABASE_*` name in the Secrets dashboard: that prefix is reserved and Supabase rejects it. The function reads the injected server key only inside the Edge runtime; it is never sent to Vercel or the browser.

The frontend calls this function only after a Supabase user with `app_metadata.role = "super_admin"` signs in.

The function's CORS is an explicit allowlist, not `*`. Set the deployed POS origin as a function secret before provisioning from the browser, or browsers will block the call (the function still requires a super-admin JWT either way):

```bash
supabase secrets set ALLOWED_ORIGIN=https://your-pos-domain.example
```

Comma-separate multiple origins (for example production plus a preview domain). Never set `VITE_DEMO_MODE` on the deployed frontend: with Supabase env vars present it is ignored, and without them the app shows a setup-error screen rather than demo data.

## 4. Create Zeus Super Admin

Create your owner/admin user in Supabase Auth. Then set `raw_app_meta_data.role` to `super_admin`.

Example SQL in the Supabase SQL editor, replacing the email:

```sql
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"super_admin"}'::jsonb
where email = 'you@example.com';
```

After this, the lock screen owner-admin mode can open with that email/password, and the admin side can create real client accounts.

## 5. Client Provisioning Flow

From Owner Admin:

1. Enter the shop name, owner email, owner password, initial cashier PIN, preset, modules, pricing, and trial.
2. Submit the client.
3. The Edge Function creates the Supabase Auth owner, store, platform client, store member, modules, preset settings, and counters.
4. On each POS device, the owner signs in once from the client lock screen to register the terminal securely.
5. On the owner workspace, open **Team**, create at least one named manager PIN, then create individual cashier PINs. PINs are hashed and cannot be shown again; each active PIN must be unique inside that shop.
6. Cashiers and managers then use only their own PIN. Their terminal session expires after 12 hours and does not retain the owner Auth session.

The shop owner manages catalog, stock, counters, staff, and reports. Only a named cashier or manager on a registered terminal can complete a sale, and they must open a cash shift first. A manager PIN is required for discounts and returns.

## 6. Offline Sale Sync

Sales are saved to IndexedDB first. When internet is available, a cashier terminal can sync queued sales through `public.record_offline_transaction(jsonb, text)` using its expiring terminal session and active cash shift. Catalog creation, stock adjustments, counter changes, and staff changes continue to require the signed-in shop owner.

That function inserts or updates:

- `transactions`
- `transaction_items`
- `payments`
- `offline_sync_events`

The server verifies the terminal session, named staff member, cash shift, store scope, product price, product cost, stock availability, discount authority, and idempotency before writing each sale. A cashier terminal never retains unit-cost or profit data locally; the server derives it from the store-owned catalog during sync. A shift with unsynced offline sales must not be closed until that queue is synced.

Returns require a manager terminal with an open shift and the original receipt number. NexaMint POS limits a return to the quantity actually sold, can restore eligible stock, creates a negative refund transaction, and prints a return receipt. Returns require an internet connection because the server must prevent duplicate refunds.

## 7. Run Smoke Test

After the migration and Edge Function are deployed, run:

```bash
npm run smoke:supabase
```

That checks whether `shop_presets` is exposed correctly through Supabase RLS and grants.

To also verify owner-admin login, set:

```bash
SUPABASE_SMOKE_ADMIN_EMAIL=you@example.com
SUPABASE_SMOKE_ADMIN_PASSWORD=your-admin-password
npm run smoke:supabase
```

To run the full production flow, including creating a test client and syncing a test sale:

```bash
SUPABASE_SMOKE_ADMIN_EMAIL=you@example.com \
SUPABASE_SMOKE_ADMIN_PASSWORD=your-admin-password \
SUPABASE_SMOKE_CREATE_CLIENT=true \
npm run smoke:supabase
```

The full smoke test creates a real Supabase Auth user, store, platform client, and transaction. Delete the smoke client/Auth user afterward if you do not want test data in the production project.

After this setup, follow [launch-readiness.md](launch-readiness.md) for the remote smoke test and physical-device acceptance criteria before taking paid customer data.

The full smoke test also checks the important security rules: a client owner can read enabled modules but cannot grant themselves new modules; an owner cannot bypass a registered cashier terminal to create a sale; an ordinary cashier cannot add a discount; and a manager return restores stock and reconciles its cash shift. Only your `super_admin` account can change `platform_clients.modules` and `store_modules`.
