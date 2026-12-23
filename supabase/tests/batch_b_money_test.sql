-- Acceptance test for 20261223010000_batch_b_high_money_fixes.sql.
-- Run in the Supabase SQL editor AFTER the migration. Read-only: raises
-- on any failure, prints ALL PASSED on success. It creates no shop
-- data; executed proof lives in supabase/ci/money-chain-e2e.sql
-- (pglite vitest + CI replay), final live proof is Zeus's terminal
-- retest (held wholesale order, two-terminal claim, offline price).
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.claim_open_order(uuid,uuid,text)',
    'public.get_report_totals(uuid,date,date,uuid)',
    'public.get_stock_reconciliation(uuid)',
    'public.reconcile_stock_derivation(uuid)',
    'public.transfer_branch_inventory(uuid,uuid,uuid,uuid,numeric,text,uuid)'
  ] loop
    if to_regprocedure(fn) is null then
      raise exception 'Batch B function % is missing', fn;
    end if;
  end loop;

  if position('priceVariance' in
       pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)) = 0 then
    raise exception 'Sale base does not honour/flag queued price variance (F4)';
  end if;
  if position('expiry_overridden_ids' in
       pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)) = 0 then
    raise exception 'FEFO expired-lot skip missing (F6)';
  end if;
  if position('payload_price_tier' in
       pg_get_functiondef('public.save_open_order(uuid,uuid,integer,jsonb,text)'::regprocedure)) = 0 then
    raise exception 'Held orders do not resolve trade prices (F5)';
  end if;
  if position('duplicateHeldCheckout' in
       pg_get_functiondef('public.record_offline_transaction(jsonb,text)'::regprocedure)) = 0 then
    raise exception 'Duplicate held checkout flag missing (F10)';
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'open_orders'
      and column_name in ('customer_id', 'price_tier', 'claim_expires_at')
    having count(*) = 3
  ) then
    raise exception 'open_orders Batch B columns missing';
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'branch_variant_inventory_quantity_nonnegative'
  ) then
    raise exception 'branch_variant_inventory >= 0 check missing (F7)';
  end if;
  raise notice 'BATCH B ACCEPTANCE: ALL PASSED';
end;
$$;
