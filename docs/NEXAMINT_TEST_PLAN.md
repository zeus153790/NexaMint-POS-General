# NexaMint Business Management Test Plan

Testing is intentionally left for the product owner/pilot team before release.
Run these checks against a non-production staging store first.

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

## Required Commands Before Production

```bash
npm run check
npm run test
npm run build
npx supabase db push
npm run smoke:supabase
```

Do not run destructive database reset commands against a live Supabase project.
