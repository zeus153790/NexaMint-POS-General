-- Rollback for 20261220150000_u1_trust_quick_wins.sql.
-- WARNING: dropping cash_drawer_events deletes recorded cash-ins; export
-- them first if any exist. Expected cash returns to the 20261008000000
-- definition (float + cash sales - drawer payouts).
drop function if exists public.get_unified_expense_totals(uuid, date, date, uuid);
drop function if exists public.set_product_active(uuid, uuid, boolean);
drop function if exists public.list_retired_products(uuid, uuid);
drop function if exists public.record_terminal_cash_in(uuid, text, numeric, text, text, text);
drop function if exists public.list_terminal_cash_ins(uuid, text);
drop function if exists public.update_platform_client_modules(uuid, text[]);

create or replace function app.cash_shift_expected_cash(target_shift_id uuid)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select
    shift_row.opening_float
    + coalesce((
      select sum(payment_row.amount) filter (where payment_row.method = 'cash')
      from public.transactions transaction_row
      join public.payments payment_row
        on payment_row.transaction_id = transaction_row.id
        and payment_row.status = 'completed'
      where transaction_row.cash_shift_id = shift_row.id
        and transaction_row.status = 'completed'
    ), 0)
    - coalesce((
      select sum(expense.amount)
      from public.operating_expenses expense
      where expense.cash_shift_id = shift_row.id
        and expense.status = 'active'
        and expense.payment_method = 'cash'
    ), 0)
  from public.cash_shifts shift_row
  where shift_row.id = target_shift_id;
$$;
revoke all on function app.cash_shift_expected_cash(uuid) from public, anon, authenticated;

drop table if exists public.cash_drawer_events;
