# NexaMint Business Management Implementation Plan

## Discovery Outcome

The current application already contains a protected retail core: terminal PIN
sessions, cash shifts, branch-scoped inventory, server-validated sales, returns,
basic reports, wallet reconciliation, and a simple operating-expense ledger.
The upgrade therefore extends those contracts instead of replacing them.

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
