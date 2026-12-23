-- Acceptance test for 20261223000000_batch_a_returns_khaata_fixes.sql.
-- Run in the Supabase SQL editor AFTER the migration. Read-only: raises on
-- any failure, prints ALL PASSED on success. It deliberately creates no
-- shop data; the executed sale/return/khaata proof lives in
-- supabase/ci/money-chain-e2e.sql (pglite vitest + CI replay), and the
-- final live proof is a real return + real credit sale on the terminal.
do $$
declare
  constraint_row record;
begin
  -- Sign-aware constraints present AND validated over existing rows
  -- (including the legacy negative return chain). NOT VALID here means
  -- some pre-existing row shape was not predicted: new writes are still
  -- guarded and returns work, but identify the rows before pilot.
  for constraint_row in
    select conname, convalidated
    from pg_constraint
    where conname in (
      'transactions_money_sign_aware',
      'transaction_items_money_sign_aware',
      'payments_amount_sign_aware')
  loop
    if not constraint_row.convalidated then
      raise exception 'Batch A constraint % is NOT VALID; find the violating rows (docs/legacy-negative-money-constraints.md), do not delete them blindly',
        constraint_row.conname;
    end if;
  end loop;
  if (select count(*) from pg_constraint
      where conname in (
        'transactions_money_sign_aware',
        'transaction_items_money_sign_aware',
        'payments_amount_sign_aware')) <> 3 then
    raise exception 'Batch A sign-aware constraints missing';
  end if;
  if exists (
    select 1 from pg_constraint
    where conname in (
      'transactions_money_nonnegative',
      'transaction_items_money_nonnegative',
      'payments_amount_nonnegative')
  ) then
    raise exception 'Old S4 nonnegative constraints still present; returns will keep failing';
  end if;

  -- Wrapper patches landed.
  if position('- ''customerId''' in
       pg_get_functiondef('public.record_offline_transaction_open_order_base(jsonb,text)'::regprocedure)) > 0 then
    raise exception 'customerId is still stripped before the khaata/pricing layers';
  end if;
  if position('''credit'', ''split''' in
       pg_get_functiondef('public.record_offline_transaction_customer_attribution_base(jsonb,text)'::regprocedure)) = 0 then
    raise exception 'credit tender is still not whitelisted in the sale wrapper';
  end if;
  if position('''bank_transfer'', ''credit''' in
       pg_get_functiondef('public.process_pos_return_customer_attribution_base(uuid,uuid,jsonb,text,text,text)'::regprocedure)) = 0 then
    raise exception 'credit refund is still not whitelisted in the return wrapper';
  end if;
  if position('post_return_credit_to_khaata' in
       pg_get_functiondef('public.process_pos_return(uuid,uuid,jsonb,text,text,text)'::regprocedure)) = 0 then
    raise exception 'outer return wrapper does not post return-to-khaata';
  end if;
  if to_regprocedure('app.post_return_credit_to_khaata(uuid,uuid)') is null then
    raise exception 'app.post_return_credit_to_khaata missing';
  end if;
  if exists (
    select 1 from pg_trigger
    where tgname = 'apply_return_credit_to_khaata'
      and tgrelid = 'public.transaction_returns'::regclass
  ) then
    raise exception 'old insert-time return trigger still present';
  end if;

  -- Khaata cached balances still agree with the ledger truth.
  if exists (
    select 1 from public.customers customer_row
    where customer_row.credit_balance <> coalesce((
      select sum(ledger_row.amount) from public.customer_credit_ledger ledger_row
      where ledger_row.customer_id = customer_row.id), 0)
  ) then
    raise exception 'a khaata balance disagrees with its ledger';
  end if;

  raise notice 'ALL PASSED';
end $$;
