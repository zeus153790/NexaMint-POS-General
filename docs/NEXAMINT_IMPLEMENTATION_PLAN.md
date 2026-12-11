# NexaMint Business Management Implementation Plan

## Discovery Outcome

The current application already contains a protected retail core: terminal PIN
sessions, cash shifts, branch-scoped inventory, server-validated sales, returns,
basic reports, wallet reconciliation, and a simple operating-expense ledger.
The upgrade therefore extends those contracts instead of replacing them.

## Critical Reliability Audit (2026-12-11)

The detailed current-state audit is in [PRODUCTION_READINESS_AUDIT.md](./PRODUCTION_READINESS_AUDIT.md).
It found two confirmed client-side defects to repair first:

1. A resumed checkout marks its local held order completed before server
   acknowledgement. Open-order listing then hides it even when the queued
   transaction failed. The retry worker also tries to save an already-synced
   checkout order as `open` before submitting the transaction RPC.
2. Supabase Auth persists an owner session, but Zustand deliberately locks on
   hydration and the owner identity needed to restore the workspace is only
   component state. This forces owners to authenticate again after refresh.

The owner session fix will use the existing Supabase-managed session and a
non-secret local intent marker. The marker is not authorization: the server
must still validate the current Supabase user and return that user's linked
shop before the app restores the owner workspace. Cashier PIN sign-in continues
to clear the broader Supabase session.

The shift schema is intentionally per store, registered device, and staff
member, with a partial unique index allowing one open shift per device. The
server is authoritative; clients currently reconcile by RPC on focus/online
and every 20 seconds. Distinct registered browser/device terminals are distinct
drawers by design; changing that requires an explicit register-sharing policy.

No production migration or deployment is part of this work. Existing migration
files are preserved; no migration was applied or changed as part of this audit.

## Gaps Closed By This Upgrade

| PRD area | Current limitation | Upgrade contract |
| --- | --- | --- |
| Inventory UI | Wide metric rows can clip currency values | Responsive valuation grid and focused inventory-health summary |
| Expenses | One paid expense row; mandatory branch; no partial payments | Categories, incurred amount, optional branch, payment rows, audit, premises and recurrence |
| P&L | Browser derives net profit from local ledger | Owner-only server P&L RPC with return/cost/expense treatment |
| Orders | No held order model | Versioned, branch-bound open-order tables and RPCs |
| Calculator | No persistent business-tool workspace | Local calculators plus owner-only saved scenarios |
| Targets | No targets | Owner-only target records separated from financial actuals |
| Modules | Only original modules are supported by provisioning | Additive entitlement keys end-to-end |

## Implementation Sequence

1. Documentation and domain rules.
2. Additive Supabase migration with RLS, constraints, audit functions, and RPCs.
3. TypeScript types and RPC service layer.
4. Owner pages for financial management, P&L, calculator, targets, and setting
   premises; cashier pages for open orders only.
5. Open-order local queue and checkout handoff.
6. Responsive layout repair and navigation/module wiring.
7. Static review, deployment instructions, and user-owned acceptance testing.

## Reliability Repair Sequence

1. Keep checkout-pending held orders visible and non-resumable until the
   idempotent transaction RPC confirms them; do not reopen an already-synced
   order during transaction retry.
2. Restore an owner workspace only when the persisted Supabase session is
   server-validated and the owner explicitly had that workspace active before
   reload. Never persist a password, owner token, or cashier PIN in app state.
3. Remove ordinary held-order management from owner navigation and route
   validation; keep it in the POS workspace.
4. Guard shift refreshes against stale asynchronous responses. Keep the current
   register-scoped shift model and its polling reconciliation unless an owner
   explicitly decides that multiple terminals share one physical drawer.
5. Add targeted unit coverage, then run local tests and a production build.
   Live Supabase and browser acceptance remain separate and are not run here.

## Migration Strategy

The migration is additive and runs after `20261009000000`. It does not rewrite
historical `operating_expenses`, transactions, returns, cashier terminals, or
cash shifts. Existing operating-expense rows remain reportable as legacy paid
operating expenses while new financial expenses use the detailed ledger.

## Rollout Order

1. Apply the migration to a staging Supabase project.
2. Deploy the updated `create-platform-client` Edge Function.
3. Deploy the frontend.
4. Enable new modules only for an internal pilot store.
5. Complete the test plan before enabling modules for paying shops.

## Intentionally Deferred

Attachments/storage, PDF export, payment-provider verification, payroll,
supplier payables, customer credit, depreciation, and automated allocation of
whole-business costs remain explicitly deferred rather than partially implied.
