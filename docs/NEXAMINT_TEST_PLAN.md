# NexaMint Business Management Test Plan

Testing is intentionally left for the product owner/pilot team before release.
Run the remaining manual/API checks against a non-production staging store first.
This repository currently has one Vitest unit-test file and a Supabase smoke
script; it does not include automated browser E2E or adversarial multi-tenant
tests. Do not use the smoke script with `SUPABASE_SMOKE_CREATE_CLIENT=true` on
production because it provisions a shop and creates operational records.

## Financial Integrity

1. Record an unpaid utility expense. Confirm it appears in P&L but not cash paid.
2. Add two payments. Confirm paid and outstanding amounts reconcile exactly.
3. Attempt an overpayment. Confirm the server rejects it.
4. Create a whole-business marketing cost. Confirm it appears once in all-business P&L and is labelled unallocated in a branch view.
5. Create an owned-premises store. Confirm rent entries are rejected.
6. Process a sale and a partial return. Confirm sales revenue, COGS, and tax reconcile to source and return transactions.
7. Change a product cost after a sale. Confirm historical COGS is unchanged.

## Security

1. Owner can create/void/pay expenses and view financial history.
2. Cashier and manager cannot invoke financial RPCs directly.
3. A user from shop A cannot read or mutate shop B financial rows, orders, targets, or calculator history.
4. A disabled module is rejected by both UI and server RPC.
5. A branch ID from another store is rejected.

## Open Orders

1. Create, hold, reopen, add a second round, and cancel an order.
2. Confirm open/held/cancelled orders never appear in sales reports.
3. Edit the same order from two sessions. Confirm the older version receives a conflict instead of overwriting.
4. Checkout once from an order. Confirm it has one completed transaction and cannot be checked out again.
5. Reduce stock before checkout. Confirm the existing checkout rejects insufficient stock.
6. Simulate a failed/queued checkout sync. Confirm the order remains visible as
   payment pending and cannot be resumed into a second sale.
7. Retry the same stable transaction ID after reconnect. Confirm exactly one
   transaction, payment, inventory deduction, and completed order exist.
8. Simulate a lost RPC response after server commit; retry and confirm the same
   successful transaction is returned without reopening the completed order.

## Authentication and Shift Sessions

1. Open owner workspace, refresh, and confirm a valid Supabase session restores
   only after the current-owner RPC succeeds.
2. Explicitly sign out; confirm refresh no longer restores the owner workspace.
3. Enter cashier PIN after owner use; confirm the owner Supabase session is
   cleared and the cashier cannot open owner routes or invoke owner RPCs.
4. Register Safari and Chrome as separate terminal devices. Confirm each has a
   distinct shift/drawer; confirm an owner/manager sees both authorized branch
   shifts in the shared shift dashboard.
5. Refresh/close a shift in one browser and verify other authorized views
   reconcile by focus/reconnect/polling. Attempt a sale on the closed shift and
   confirm the server rejects it.

## Calculator and Targets

1. Verify gross margin, markup, target price, discount, break-even, target sales, daily target, and stock-profit formulas with known figures.
2. Save, reopen, duplicate, filter, and delete calculation scenarios.
3. Confirm saved scenarios do not alter a product, transaction, or report.
4. Create a target and confirm it is absent from actual sales/profit totals.

## Responsive and Regression

Check wide desktop, laptop, tablet, and 390px mobile layouts. Verify no
currency card clips, no unintended horizontal scrolling, usable checkout,
existing cash shifts, staff PINs, scanner, receipt printing, returns, offline
queue, catalog updates, and branch isolation.

## Local Commands (No Live Backend)

```bash
npm run check
npm run test
npm run build
```

The Supabase migration and smoke test are not generic local validation steps.
Review them separately and run only against a confirmed non-production
environment. Never run destructive database reset commands against production.
