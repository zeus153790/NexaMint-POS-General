-- Acceptance test for 20261223020000_batch_c_essential_product_security.sql.
-- Run in the Supabase SQL editor AFTER the migration. Read-only: raises
-- on any failure, prints ALL PASSED on success. Executed proof lives in
-- supabase/ci/batch-c-e2e.sql (pglite vitest + CI replay); final live
-- proof is Zeus's retest (cashier manual item, owner sell, quick-add).
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.approve_terminal_manual_item(uuid,text,text,numeric)',
    'public.create_terminal_quick_product(uuid,text,text,jsonb)',
    'public.get_active_owner_cash_shift(uuid,uuid)',
    'public.open_owner_cash_shift(uuid,uuid,numeric,text)',
    'public.close_owner_cash_shift(uuid,uuid,numeric,text)'
  ] loop
    if to_regprocedure(fn) is null then
      raise exception 'Batch C function % is missing', fn;
    end if;
  end loop;

  if position('Manual item needs manager approval' in
       pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)) = 0 then
    raise exception 'Manual-item gate missing in sale wrapper';
  end if;
  if position('is_owner_sale' in
       pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)) = 0 then
    raise exception 'Owner selling missing in sale wrapper';
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'discount_approvals'
      and column_name = 'purpose'
  ) then
    raise exception 'discount_approvals.purpose missing';
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'cash_shifts'
      and column_name = 'owner_user_id'
  ) then
    raise exception 'cash_shifts.owner_user_id missing';
  end if;

  foreach fn in array array[
    'public.create_product_with_opening_stock(jsonb)',
    'public.get_current_platform_client()',
    'public.get_wallet_reconciliation(uuid, uuid, date)',
    'public.list_store_branches(uuid)',
    'public.list_store_payment_accounts(uuid, uuid)',
    'public.receive_stock_with_cost(uuid, uuid, uuid, numeric, numeric, text, text, uuid)',
    'public.receive_stock_with_supplier(uuid, uuid, uuid, numeric, numeric, text, text, uuid, uuid)',
    'public.record_inventory_movement(jsonb)',
    'public.record_store_operating_expense(uuid, uuid, date, text, text, numeric, text, uuid, text, text)',
    'public.retire_store_payment_account(uuid, uuid)',
    'public.retire_store_supplier(uuid, uuid)',
    'public.transfer_branch_inventory(uuid, uuid, uuid, uuid, numeric, text, uuid)',
    'public.get_active_owner_cash_shift(uuid,uuid)',
    'public.open_owner_cash_shift(uuid,uuid,numeric,text)',
    'public.close_owner_cash_shift(uuid,uuid,numeric,text)'
  ] loop
    if has_function_privilege('anon', fn, 'execute') then
      raise exception 'anon can still execute %', fn;
    end if;
    if not has_function_privilege('authenticated', fn, 'execute') then
      raise exception 'authenticated lost execute on %', fn;
    end if;
  end loop;

  raise notice 'ALL PASSED';
end $$;
