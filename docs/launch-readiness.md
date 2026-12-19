# NexaMint POS Launch Readiness

Use this as the final go-live checklist for each production environment and first pilot shop. The application is deliberately released with only the workflows that are implemented and tested: simple-stock retail products, named staff PINs, cash shifts, cashier sales, manager refunds, owner catalog and reports, platform provisioning, and branch-scoped inventory and terminals.

## Verified In This Workspace

- TypeScript check, unit tests, production build, and whitespace validation pass locally.
- A fresh local PostgreSQL database accepts every migration in `supabase/migrations` in filename order.
- Store-isolation rules, owner/cashier/manager boundaries, branch-scoped inventory, server-side sale validation, cash-shift checks, terminal registration, refunds, configuration permissions, subscription lockouts, and counter ownership rules are exercised locally.
- Desktop and a 390px phone viewport have been checked for the cashier checkout flow. The mobile payment screen keeps exact tender, change, receipt summary, and confirmation in the first viewport.

## Required Before A Shop Goes Live

1. Apply **every** migration in `supabase/migrations` to the target Supabase project. Do not selectively apply the original core schema.
2. Deploy `supabase/functions/create-platform-client`. Hosted Supabase injects its server credentials into the Edge runtime; do not try to create reserved `SUPABASE_*` secrets manually.
3. Configure the deployed frontend with `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`; never expose a service-role or secret key to the browser, and never set `VITE_DEMO_MODE` on a shop deployment (missing Supabase vars show a setup-error screen, not demo data). Set the Edge Function `ALLOWED_ORIGIN` secret to the deployed POS origin so browser provisioning calls pass CORS.
4. Create one Auth user with `app_metadata.role = "super_admin"`, sign in as that user, and provision the first shop from the platform workspace.
5. Run `npm run smoke:supabase` against the target project. Resolve every grant, RLS, RPC, or DNS failure before accepting a real sale.
6. Create the shop's Main branch, then create extra branches only when the shop's Multi-branch module is enabled. Assign every staff member and terminal to the intended branch before using a PIN.
7. On the actual shop hardware, register a terminal, create a manager and individual cashier PINs, open a cash shift, complete a sale, print a receipt, close the shift, and reconcile the cash difference.
8. Test each device the shop will actually use: phone camera, USB/Bluetooth scanner, browser print, and any supported ESC/POS printer. Browser capabilities and printer drivers vary by model and operating system.
9. Test offline behavior deliberately: disable the internet, sell and print a receipt, restore the connection, sync the queue, and confirm the transaction and stock records appear exactly once in Supabase.
10. Confirm daily backups, restore ownership, support contacts, monitored Edge Function logs, and an incident process before accepting paid customer data.

## Operator Rules

- Give every cashier and manager their own PIN. Do not share owner accounts or reuse local demo PINs.
- Shop owners create products, manage stock, counters, branches, staff, and reports. Cashiers use a registered terminal and an open shift to sell only at their assigned branch; managers use the same terminal flow and can approve returns.
- Deactivating a client or allowing its trial to expire locks both terminal activity and owner-side configuration RPCs. Reactivate the subscription from the platform workspace before changing shop data again.
- Close and reconcile every cash shift before the day ends. Resolve queued or failed offline transactions before changing devices or retiring a terminal.
- Use a manager account for discounts and returns so the audit trail can identify the person who approved them.

## Product Boundary

Do not advertise variants, batch/expiry tracking, serial/warranty tracking, loyalty, suppliers, promotions, or companion scanning as live workflows yet. Their future data-model directions may exist in the repository, but they are not enabled in the supported retail release. Multi-branch is available only for a shop with the licensed module enabled and after its staff, terminals, inventory, and transfer workflow have passed the branch acceptance checks. KBZPay and WavePay are manual cashier confirmations until verified merchant integrations are added.

## Go / No-Go Rule

The project is ready for a controlled pilot only after the remote smoke test and the physical-device acceptance test both pass. Until then, it is a locally verified release candidate, not a production shop deployment.
