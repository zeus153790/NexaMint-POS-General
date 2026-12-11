# NexaMint Business Management Architecture

## Existing Foundation Reused

| Area | Existing contract reused |
| --- | --- |
| Store isolation | Supabase store IDs, RLS, security-definer RPCs and `app.can_manage_store_staff` |
| Branch isolation | `branches`, branch inventory, terminal branch binding, and `app.resolve_store_branch` |
| Sales integrity | `record_offline_transaction(jsonb, text)` server validation, stable local IDs, price/cost snapshots |
| Returns | linked return transactions with cumulative tax allocation |
| Owner access | Supabase Auth owner session; cashier access stays terminal-token/PIN based |
| Offline sales | IndexedDB queues, idempotent sync, remote refresh events |
| Modules | `store_modules`, `platform_clients.modules`, presets, Edge Function provisioning |

## New Bounded Contexts

### Financial Management

`expense_categories`, `financial_expenses`, `financial_expense_payments`,
`recurring_expense_templates`, and `financial_audit_log` model incurred costs
separately from actual payment movements. The existing `operating_expenses`
ledger remains intact for historical compatibility and cash-drawer payout
records.

### Financial Reporting

`get_financial_profit_loss` reads completed transactions, linked returns,
transaction item cost snapshots, financial expenses, and expense payments.
It returns an authoritative branch or whole-business accounting view. The
browser may display cached figures, but it never writes financial totals.

### Open Orders

`open_orders` and `open_order_items` hold draft commercial intent, not sales.
Each write carries the expected version; stale updates fail rather than silently
overwriting another terminal. Checkout invokes the existing transaction flow
and marks the order completed only after the receipt has been accepted.

### Business Tools

`business_calculations` and `business_targets` store owner-only analytical
scenarios. They never feed sales, stock, expense, or Profit and Loss ledgers.

## Security Boundary

- Owner-only financial configuration and reporting are enforced in every RPC.
- Cashiers and managers retain only registered-terminal selling and return
  access; they cannot query financial rows or saved calculations.
- Branch IDs are always validated against the target store. `NULL` on a
  financial expense means a whole-business expense, never an implicit copy to
  every branch.
- All financial mutations are append-audited. Voids and cancellations remain
  visible rather than being deleted.
- Direct table access is revoked from browser roles; RPCs are the write path.

## Offline Policy

| Workflow | Policy |
| --- | --- |
| Sales | Existing IndexedDB queue and idempotent server sync |
| Open orders | Local draft queue, stable client ID, version-checked server save |
| Calculator | Fully local; saved scenarios sync when online |
| Expenses and payments | Online-first to avoid financial conflicts |
| P&L | Server-authoritative with a visible freshness note |

## Module Enforcement

The same module key must exist in TypeScript, preset capabilities, provisioning
logic, database checks, and server RPC checks. A hidden frontend item is never
considered entitlement enforcement.
