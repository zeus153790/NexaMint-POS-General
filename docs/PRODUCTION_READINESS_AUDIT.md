# NexaMint POS Production Readiness Audit

Audit snapshot: 2026-12-11. This is a source and migration review, not a live
penetration test, staging acceptance run, or production certification.

## Architecture

- React 19 and TypeScript render a single Vite application from `src/App.tsx`.
- `App.tsx` chooses the POS, owner, or platform-admin workspace from the
  Zustand `sessionRole`; `LockScreen.tsx` performs sign-in and terminal setup.
- Zustand persists shop/catalog-safe data in `general-pos-store`, but its
  hydration merge intentionally forces `isUnlocked=false` and `sessionRole=client`.
- The one Supabase JS client persists Supabase Auth in browser storage. Owners
  authenticate with email/password; cashiers receive a separate, expiring PIN
  terminal token stored in `sessionStorage`. Registered-device credentials are
  stored per shop in `localStorage`.
- Sales and held orders are first durably queued in IndexedDB. SQL RPCs validate
  the terminal, branch, shift, inventory and transaction identity. The open
  order checkout RPC composes transaction recording and order completion in one
  database transaction.
- Shift rows belong to a store, branch, registered terminal device and staff
  member. One open shift per store/device is enforced by a partial unique index.

## Critical Workflows

### Held order checkout

```text
POS cart -> save_open_order RPC + local IndexedDB copy
         -> resume -> validate current product/price/stock -> reconstruct cart
         -> save edited order -> durable transaction queue -> local stock/cart
         -> record_offline_transaction RPC
            [transaction + payment + inventory + linked-order completion]
```

The server RPC is atomic and transaction IDs use store-scoped local IDs for
idempotency. The client had a visibility/retry defect around the durable queue:
it marked a local order completed before remote acknowledgement, filtered that
order out of the active list, and tried to save it back as `open` on retry.

### Owner and cashier session

```text
Owner email/password -> Supabase Auth -> get_current_platform_client RPC
                     -> owner workspace (owner role in in-memory POS state)
Cashier PIN -> verify_cashier_pin RPC -> expiring terminal token -> POS role
            -> sign out Supabase owner session before enabling cashier session
```

Supabase Auth persistence is configured, but store hydration intentionally locks
the UI. The lock screen previously did not inspect the existing owner session;
its `ownerAuthenticatedClientId` existed only in React component state. This is
why an owner had to enter credentials again after refreshing.

## Findings and Priority

| Priority | Finding | Evidence / impact | Remediation state |
| --- | --- | --- | --- |
| P0 | Checkout-pending held order can disappear or be reopened before server confirmation | `PaymentModal` queues the sale and marks the local order completed. | Fixed in workspace: the active queue overlays a non-resumable payment-pending row until confirmation, including remote-list failure; pending rows cannot be cancelled or reloaded as open. Not yet deployed or acceptance-tested against staging. |
| P0 | Checkout retry can attempt to reopen an already-completed server order | Previously, `syncQueuedOpenOrders` could save a checkout-pending order as `open` before transaction retry. | Fixed in workspace: server-backed pending checkout orders are left to the idempotent checkout RPC; local-only drafts still sync before checkout. Not yet verified against staging data. |
| P1 | Owner session is not restored to the owner workspace after refresh | Supabase persists the Auth session, but Zustand re-locks and the lock screen stores owner identity only in component state. | Fixed in workspace: explicit per-tab owner-workspace intent is restored only after server-side identity validation. Needs staging tests for refresh, logout, tab isolation, and cashier handoff. |
| P1 | Owner navigation mixes cashier held-order operations into management | `shopOwnerNavItems`, owner view validation, and order panel route allowed the ordinary held-order queue in owner mode. | Fixed in workspace: held orders are removed from owner navigation and owner route validation; operational access remains role-gated. |
| P1 | Shift refresh is polling-only and can accept stale async results | Shift panels poll every 20 seconds and refresh on focus/online; no Supabase Realtime subscription exists in source. | Fixed in workspace: stale async responses are ignored and refresh errors are surfaced. Cross-device updates still rely on polling; Realtime needs a reviewed DB publication and policy design. |
| P1 | A cashier PIN token is stored in browser `sessionStorage`; device registration token is in `localStorage` | Tokens are not plaintext PINs and RPCs validate them, but browser storage is exposed to same-origin script compromise. No privileged service-role key reference was found in frontend source/public assets during this source scan. | Risk documented; avoid storing secrets in UI state/logs and review CSP/XSS defenses before wider rollout. |
| P1 | Critical integration and multi-browser coverage is absent | Repository has one POS store Vitest file and a Supabase smoke script; there is no checked-in browser E2E suite or isolated tenant/shift concurrency test suite. | Local unit/build checks only here; staging acceptance remains required. |
| P2 | Shift model can surprise users comparing distinct browsers | A shift is intentionally per registered device and staff member. Safari and Chrome have separate browser storage and usually separate device registrations, so they are separate drawers, not mirrors of one shift. | Documented; do not merge distinct drawers without a product decision. Owner/manager dashboard lists authorized branch shifts. |
| P2 | Cross-browser shift list freshness is bounded by polling | Manager dashboard and terminal panel refresh on focus/online and every 20 seconds. | Reconciliation is present; no claim of instant Realtime delivery. |

## Security and Integrity Review

- The original core migration enables RLS on its core store, catalog,
  transaction, and payment tables. New open-order tables also enable RLS and
  revoke direct browser-table access; their RPCs validate owner membership or
  the registered terminal and branch.
- Cashier PIN verification is server-side. The browser receives a scoped,
  expiring terminal session, not the PIN hash or owner access token.
- Store and branch IDs are supplied by the client but are checked in RPCs; the
  source review did not run cross-tenant adversarial API tests.
- `record_offline_transaction` uses `(store_id, local_id)` idempotency and the
  open-order wrapper locks the order row before validating and completing it.
- The current evidence does not prove every historic migration's policy
  composition, storage policies, or production grants are correct. Those need
  staging tests using separate owners and cashier sessions.
- No production secrets, migrations, or deployment actions were performed in
  this audit/repair task.

## Observed Live Cash-Payout Error

The supplied production screenshot reports that PostgREST cannot find
`public.list_terminal_cash_drawer_expenses(target_store_id, terminal_token)`.
The frontend RPC call matches the repository definition in
`20261008000000_add_manager_cash_drawer_payouts.sql` (`uuid, text`), including
the execute grant. That source inspection cannot establish whether the linked
production database has that exact function or whether its API schema cache is
current. Verify `to_regprocedure('public.list_terminal_cash_drawer_expenses(uuid,text)')`
against the production project before changing anything. If the function
exists, refresh the PostgREST schema cache using the platform's documented
procedure; if it is absent, compare the remote migration history and function
definition first. Do not blindly replay old migrations.

## Performance and Operations

- Shift state is fetched by narrow RPCs; dashboard polling is 20 seconds and
  owner branch data refreshes separately. Realtime and measured query plans are
  not present, so no latency or scale claim is made.
- No application-wide bundle, query-plan, or large-catalog benchmark has been
  executed. Avoid claiming performance readiness without measurements.
- Recovery for queued checkout: keep the held order visible as pending, retain
  the stable transaction local ID, restore network/shift/stock conditions, then
  retry the transaction sync. Do not create a second sale from the same held
  order.

## Current Release Gate

Production readiness is **not established**. The local code can be checked with
`npm test`, `npm run check`, and `npm run build`; the owner-led staging plan
must additionally cover payment retries, two independent stores, branch/RLS
access, offline recovery, and the documented terminal-per-drawer behavior.
Production deployment and Supabase migration execution are explicitly outside
this task.
