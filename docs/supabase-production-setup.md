# Supabase Production Setup

Use this checklist when connecting General POS to a real Supabase project.

## 1. Create Project And Env

Create a Supabase project, then copy the project URL and publishable key into `.env.local`.

```bash
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=your-publishable-key
```

Do not put the service role key in any frontend `.env` file.

## 2. Apply Database Migration

Run the SQL in `supabase/migrations/0001_general_pos_core.sql` against the project.

The migration creates:

- Tenant/store tables with RLS.
- Platform client tables for Zeus owner admin.
- Shop presets, module toggles, counters, products, transactions, payments, printer settings, and offline sync events.
- `public.record_offline_transaction(jsonb)` so offline sales sync into real sales tables.

## 3. Deploy Edge Function

Deploy `supabase/functions/create-platform-client`.

The function must have these server-side secrets:

```bash
SUPABASE_URL=...
SUPABASE_ANON_KEY=...
SUPABASE_SERVICE_ROLE_KEY=...
```

The frontend calls this function only after a Supabase user with `app_metadata.role = "super_admin"` signs in.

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

1. Enter the shop name, owner email, owner password, cashier PIN, preset, modules, pricing, and trial.
2. Submit the client.
3. The Edge Function creates the Supabase Auth owner, store, platform client, store member, modules, preset settings, and counters.
4. The client can sign in from the client lock screen with owner email/password, then open the terminal with the assigned cashier PIN.

## 6. Offline Sale Sync

Sales are saved to IndexedDB first. When the client owner is signed in and internet is available, Sync Now sends queued sales to Supabase through `public.record_offline_transaction(jsonb)`.

That function inserts or updates:

- `transactions`
- `transaction_items`
- `payments`
- `offline_sync_events`

All writes stay under RLS using the signed-in owner/member session.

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

The full smoke test also checks the important platform-control rule: a client owner can read enabled modules but cannot grant themselves new modules. Only your `super_admin` account can change `platform_clients.modules` and `store_modules`.
