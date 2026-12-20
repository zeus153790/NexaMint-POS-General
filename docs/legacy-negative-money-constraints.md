# Legacy negative-money rows and NOT VALID constraints

Status (live, 2026-12-20): after migration
`20261220130000_scale_safety_nets.sql`, three money constraints remain
**NOT VALID** on production:

- `transactions.transactions_money_nonnegative`
- `transaction_items.transaction_items_money_nonnegative`
- `payments.payments_amount_nonnegative`

Reason: one legacy return chain contains negative money values, so
`VALIDATE CONSTRAINT` failed during the migration (by design it raised a
NOTICE and continued). NOT VALID still enforces the check on every new
insert/update — only the pre-existing violating rows are exempt. No data was
deleted.

## Find the violating rows (read-only)

```sql
select id, store_id, subtotal, discount, tax, total, created_at
from public.transactions
where subtotal < 0 or discount < 0 or tax < 0 or total < 0;

select id, transaction_id, unit_price, quantity, line_total
from public.transaction_items
where unit_price < 0 or quantity <= 0 or line_total < 0;

select id, transaction_id, amount, method, created_at
from public.payments
where amount < 0;
```

## Cleanup + validate (owner decision first)

1. Decide with the owner: test data, or a real return that was booked with
   negative amounts? Returns should be positive rows linked to the original
   sale (see `process_pos_return`), never negative sales.
2. Correct the rows in a reviewed migration (re-book or zero-with-audit-note),
   never by ad-hoc delete. Keep an audit trail entry explaining the change.
3. Validate:

```sql
alter table public.transactions validate constraint transactions_money_nonnegative;
alter table public.transaction_items validate constraint transaction_items_money_nonnegative;
alter table public.payments validate constraint payments_amount_nonnegative;
```

4. Confirm all three show `convalidated = true` in `pg_constraint`.
