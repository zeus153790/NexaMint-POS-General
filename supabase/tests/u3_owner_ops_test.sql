-- Acceptance test for 20261220170000_u3_owner_daily_ops.sql.
-- Raises on any failure; prints ALL PASSED on success. Read-only.
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.receive_stock_batch(uuid,uuid,uuid,text,text,jsonb)',
    'public.write_off_stock_lot(uuid,uuid,numeric,text,uuid)',
    'public.update_store_expiry_settings(uuid,integer,text)',
    'public.bulk_update_product_prices(uuid,jsonb)',
    'public.get_report_splits(uuid,date,date,uuid)'
  ] loop
    if to_regprocedure(fn) is null then
      raise exception 'U3 RPC % missing', fn;
    end if;
    if has_function_privilege('anon', fn, 'execute') then
      raise exception 'anon can execute U3 owner RPC %', fn;
    end if;
    if not has_function_privilege('authenticated', fn, 'execute') then
      raise exception 'authenticated cannot execute U3 RPC %', fn;
    end if;
  end loop;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'stores'
      and column_name in ('expiry_alert_days', 'expired_sale_policy')
    having count(*) = 2
  ) then
    raise exception 'stores expiry settings columns missing';
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'stock_items'
      and column_name in ('unit_cost', 'supplier_id', 'received_movement_id')
    having count(*) = 3
  ) then
    raise exception 'stock_items lot columns missing';
  end if;
  if pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
       not like '%Expired stock cannot be sold%' then
    raise exception 'sale wrapper does not block expired stock';
  end if;
  if pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
       not like '%discount_approvals%' then
    raise exception 'sale wrapper lost the U2 discount approval gate';
  end if;
  if pg_get_functiondef('public.get_terminal_catalog(uuid,text)'::regprocedure)
       like '%include_cost := true%' then
    raise exception 'terminal catalog must not include lot cost';
  end if;
  raise notice 'ALL PASSED';
end $$;
