# General POS

Offline-ready modular POS starter for Myanmar retail shops.

## What Is Implemented

- One React + TypeScript + Vite PWA shell.
- Shop presets and module toggles.
- Counter/department filtering.
- Manual item entry, product grid sales, camera scan modal, and hardware scanner listener.
- Cart, discount, cash/QR/manual payment confirmation, offline transaction queue, and receipt printing.
- Browser receipt printing and WebSerial ESC/POS printing path.
- Product tracking model for variants, batch, expiry, serial, and warranty.
- Owner admin side for creating shop clients, assigning modules, setting plan/trial/pricing, and activating/deactivating accounts.
- Client terminal side that loads the selected client's enabled modules and counters.
- Supabase migration draft with RLS and explicit Data API grants.
- Supabase Edge Function scaffold for Zeus owner-admin provisioning.
- Supabase RPC for syncing offline sales into transactions, items, payments, and sync events.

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

Apply the SQL in `supabase/migrations/0001_general_pos_core.sql` after creating the Supabase project.
The frontend intentionally does not use any service role key.

For production setup, follow [docs/supabase-production-setup.md](docs/supabase-production-setup.md).
After Supabase is configured, `npm run smoke:supabase` verifies the backend grants/RLS and can optionally run a full provisioning + sale sync smoke test.

## Demo Access

- Owner admin PIN: `9999`
- Demo client PINs: `1234`, `2468`, `1357`

The owner admin flow mirrors the previous restaurant POS pattern: create client, choose preset, choose modules, set pricing/trial, then open that client's POS terminal.

From the owner admin screen:

- `Refresh` loads provisioned clients from Supabase when configured.
- Module toggles update the local client and, for provisioned clients, push to `platform_clients.modules` and `store_modules`.
- Activate/deactivate updates the local client and, for provisioned clients, pushes to `platform_clients.is_active`.
- Inactive or expired-trial clients cannot open the client terminal.
- Provisioned client owners can sign in from the client lock screen with owner email/password, then use the cashier PIN to open the terminal.
- Supabase owner-admin accounts can sign in from the lock screen when their Auth `app_metadata.role` is `super_admin`.
- Client owners can read their enabled modules, but only the owner-admin account can change paid module access in Supabase.

## Production Provisioning Shape

The local owner admin can save client drafts immediately. When Supabase is configured and the owner admin is authenticated with `app_metadata.role = "super_admin"`, the `create-platform-client` Edge Function can provision:

- Supabase Auth owner user
- Store row
- Store owner/member row
- Platform client row
- Store preset settings
- Enabled store modules
- Default counters from the selected preset

The Edge Function uses `SUPABASE_SERVICE_ROLE_KEY` only on the server side. Do not put service role keys in frontend env files.

Offline sale sync uses `public.record_offline_transaction(jsonb)` so queued IndexedDB sales become real Supabase `transactions`, `transaction_items`, `payments`, and `offline_sync_events` rows after the client owner signs in.
# NexaMint-POS-General
