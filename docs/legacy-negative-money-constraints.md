# Negative-money rows and the sign-aware constraints

## Corrected diagnosis (2026-12-23, Batch A)

The previous version of this doc said one legacy return chain held
negative money and suggested cleaning those rows up and validating the
S4 nonnegative constraints. **That was a misdiagnosis, and following it
would have corrupted return history.** The 2026-12-23 senior IT audit
(money F1) established the real shape:

- Returns are negative rows **by design**: the return transaction
  (`metadata.source = 'return'`) has negative subtotal/tax/total, its
  items have negative quantity and line_total, and the refund payment
  has a negative amount. Reports, shift expected cash, wallet
  reconciliation and P&L all net against those negative rows.
- S4 (`20261220130000_scale_safety_nets.sql`) added nonnegative check
  constraints. They stayed **NOT VALID** because the legacy return chain
  violated them — but NOT VALID only exempts pre-existing rows. Every
  new insert/update is still checked, so **every return since S4 failed**
  with a check violation and rolled back.
- Validating the nonnegative constraints could never succeed while
  returns are negative, and "cleaning" the legacy rows would break the
  netting sums above. Never delete or re-book return rows to satisfy a
  sign constraint.

## Fix (migration `20261223000000_batch_a_returns_khaata_fixes.sql`)

The three S4 constraints are replaced with sign-aware ones:

- `transactions.transactions_money_sign_aware` — discount >= 0; a return
  row (`metadata.source = 'return'`) must have subtotal/tax/total <= 0,
  any other row must have them >= 0.
- `transaction_items.transaction_items_money_sign_aware` — unit_price
  >= 0, quantity <> 0, and quantity/line_total agree in sign (sale line
  positive, return line negative, zero line_total allowed either way for
  free items).
- `payments.payments_amount_sign_aware` — a return payment
  (`metadata.source = 'return'`) must be <= 0, any other payment >= 0.

The legacy negative return chain satisfies these expressions, so
`VALIDATE CONSTRAINT` succeeds with **no data deletion**. The migration
adds them NOT VALID first (guards new writes immediately), then attempts
validation; a failure is a NOTICE, not an abort, and means some
pre-existing row shape was not predicted.

## If a sign-aware constraint is ever NOT VALID

Find the violating rows (read-only):

```sql
select id, store_id, subtotal, discount, tax, total, metadata, created_at
from public.transactions
where not (
  discount >= 0 and (
    (coalesce(metadata ->> 'source', '') = 'return'
      and subtotal <= 0 and tax <= 0 and total <= 0)
    or (coalesce(metadata ->> 'source', '') <> 'return'
      and subtotal >= 0 and tax >= 0 and total >= 0)
  ));

select id, transaction_id, unit_price, quantity, line_total
from public.transaction_items
where not (
  unit_price >= 0 and quantity <> 0 and (
    (quantity > 0 and line_total >= 0)
    or (quantity < 0 and line_total <= 0)
  ));

select id, transaction_id, amount, method, metadata, paid_at
from public.payments
where not (
  (coalesce(metadata ->> 'source', '') = 'return' and amount <= 0)
  or (coalesce(metadata ->> 'source', '') <> 'return' and amount >= 0)
);
```

Decide with the owner what each row actually is (test data, a return
missing its `source` marker, a genuinely corrupt sale). Correct in a
reviewed migration with an audit note, never by ad-hoc delete. Then:

```sql
alter table public.transactions validate constraint transactions_money_sign_aware;
alter table public.transaction_items validate constraint transaction_items_money_sign_aware;
alter table public.payments validate constraint payments_amount_sign_aware;
```

Confirm all three show `convalidated = true` in `pg_constraint`
(`supabase/tests/batch_a_money_test.sql` checks exactly this).
