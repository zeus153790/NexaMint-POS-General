-- CI smoke checks after replaying all migrations (Batch S4).
-- Runs against the ephemeral replay database only. Any failure raises.
-- Deliberately unauthenticated: money RPCs must reject, not succeed.
-- (Full sale/return flows need a provisioned shop + terminal; the
-- staging acceptance tests in supabase/tests/ cover those.)

do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.record_offline_transaction(jsonb,text)',
    'public.process_pos_return(uuid,uuid,jsonb,text,text,text)',
    'public.save_open_order(uuid,uuid,integer,jsonb,text)',
    'public.list_open_orders(uuid,uuid,text,boolean)',
    'public.count_open_orders(uuid,uuid,text)',
    'public.get_owner_catalog(uuid,uuid)',
    'public.get_terminal_catalog(uuid,text)',
    'public.verify_cashier_pin(uuid,text,text)',
    'public.save_cashier_profile(uuid,uuid,text,text,text,boolean,uuid[])',
    'public.get_terminal_pin_lock_status(uuid,text)',
    'public.unlock_cashier_terminal_pin_lock(uuid,uuid)',
    'app.is_weak_pin(text)'
  ]
  loop
    if to_regprocedure(fn) is null then
      raise exception 'SMOKE FAIL: function % missing after replay', fn;
    end if;
  end loop;
  raise notice 'SMOKE PASS: core RPC surface exists';

  -- S4 indexes + constraints landed.
  if to_regclass('public.idx_transaction_items_transaction') is null then
    raise exception 'SMOKE FAIL: transaction_items(transaction_id) index missing';
  end if;
  if not exists (select 1 from pg_constraint where conname = 'products_stock_nonnegative') then
    raise exception 'SMOKE FAIL: products stock constraint missing';
  end if;
  raise notice 'SMOKE PASS: S4 index + constraints';

  -- Weak PINs blocked, ordinary PINs allowed.
  if not app.is_weak_pin('1234') or app.is_weak_pin('7391') then
    raise exception 'SMOKE FAIL: weak-PIN detector wrong';
  end if;
  raise notice 'SMOKE PASS: weak-PIN detector';

  -- Unauthenticated calls must fail closed.
  begin
    perform public.count_open_orders(gen_random_uuid(), null, null);
    raise exception 'SMOKE FAIL: count_open_orders accepted unauthenticated call';
  exception when others then
    if sqlerrm like 'SMOKE FAIL%' then raise; end if;
  end;
  begin
    perform public.get_owner_catalog(gen_random_uuid(), gen_random_uuid());
    raise exception 'SMOKE FAIL: get_owner_catalog accepted unauthenticated call';
  exception when others then
    if sqlerrm like 'SMOKE FAIL%' then raise; end if;
  end;
  begin
    perform public.save_cashier_profile(
      gen_random_uuid(), null, 'Smoke', 'cashier', '1234', true,
      array[gen_random_uuid()]
    );
    raise exception 'SMOKE FAIL: weak PIN accepted by save_cashier_profile';
  exception when others then
    if sqlerrm like 'SMOKE FAIL%' then raise; end if;
    if sqlerrm not like '%too easy to guess%' then
      raise exception 'SMOKE FAIL: weak PIN rejected for wrong reason: %', sqlerrm;
    end if;
  end;
  raise notice 'SMOKE PASS: unauthenticated/weak-PIN calls fail closed';
end;
$$;

-- Follow-up 2026-12-20: owner/admin RPCs must not be anon-executable
-- (migration 20261220140000), terminal RPCs must stay anon-executable.
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.register_cashier_terminal_device(uuid,text,uuid)',
    'public.revoke_cashier_terminal_device(uuid,uuid)',
    'public.list_cashier_terminal_devices(uuid)',
    'public.save_cashier_profile(uuid,uuid,text,text,text,boolean,uuid[])',
    'public.list_cashier_profiles(uuid)',
    'public.save_store_branch(uuid,uuid,text,text,text,text,boolean)',
    'public.save_store_counter(uuid,uuid,text,text)',
    'public.retire_store_counter(uuid,uuid,uuid)',
    'public.save_store_payment_account(uuid,uuid,uuid,text,text,text,text,boolean,boolean)',
    'public.save_store_supplier(uuid,uuid,text,text,text,text,text,boolean)',
    'public.save_wallet_reconciliation(uuid,uuid,uuid,date,numeric,text)',
    'public.update_product_catalog(jsonb)',
    'public.update_store_checkout_settings(uuid,numeric)',
    'public.unlock_cashier_terminal_pin_lock(uuid,uuid)'
  ] loop
    if has_function_privilege('anon', fn, 'execute') then
      raise exception 'SMOKE FAIL: anon can execute owner RPC %', fn;
    end if;
    if not has_function_privilege('authenticated', fn, 'execute') then
      raise exception 'SMOKE FAIL: authenticated cannot execute owner RPC %', fn;
    end if;
  end loop;
  foreach fn in array array[
    'public.verify_cashier_pin(uuid,text,text)',
    'public.get_terminal_catalog(uuid,text)',
    'public.record_offline_transaction(jsonb,text)'
  ] loop
    if not has_function_privilege('anon', fn, 'execute') then
      raise exception 'SMOKE FAIL: terminal RPC % lost anon execute', fn;
    end if;
  end loop;
  raise notice 'SMOKE PASS: anon owner-RPC revocation';
end $$;

-- U2 2026-12-20: manager discount approval RPC + table (20261220160000).
do $$
begin
  if to_regprocedure('public.approve_terminal_discount(uuid,text,text,numeric)') is null then
    raise exception 'SMOKE FAIL: approve_terminal_discount missing';
  end if;
  if not has_function_privilege('anon', 'public.approve_terminal_discount(uuid,text,text,numeric)', 'execute') then
    raise exception 'SMOKE FAIL: approve_terminal_discount lost anon execute';
  end if;
  if to_regclass('public.discount_approvals') is null then
    raise exception 'SMOKE FAIL: discount_approvals table missing';
  end if;
  raise notice 'SMOKE PASS: U2 discount approval';
end $$;

-- U3 2026-12-20: owner daily ops RPCs are owner-only (20261220170000).
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.receive_stock_batch(uuid,uuid,uuid,text,text,jsonb)',
    'public.write_off_stock_lot(uuid,uuid,numeric,text,uuid)',
    'public.update_store_expiry_settings(uuid,integer,text)',
    'public.bulk_update_product_prices(uuid,jsonb)',
    'public.get_report_splits(uuid,date,date,uuid)',
    'public.get_owner_catalog(uuid,uuid)'
  ] loop
    if to_regprocedure(fn) is null then
      raise exception 'SMOKE FAIL: U3 RPC % missing', fn;
    end if;
    if has_function_privilege('anon', fn, 'execute') then
      raise exception 'SMOKE FAIL: anon can execute U3 owner RPC %', fn;
    end if;
    if not has_function_privilege('authenticated', fn, 'execute') then
      raise exception 'SMOKE FAIL: authenticated cannot execute U3 RPC %', fn;
    end if;
  end loop;
  if pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
       not like '%Expired stock cannot be sold%' then
    raise exception 'SMOKE FAIL: sale wrapper lost the U3 expiry guard';
  end if;
  raise notice 'SMOKE PASS: U3 owner daily ops';
end $$;

-- U4a 2026-12-20: khaata + supplier payables (20261220180000).
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.set_customer_credit(uuid,uuid,boolean,numeric)',
    'public.list_khaata_balances(uuid)',
    'public.record_customer_repayment(uuid,uuid,numeric,text,text,text,uuid)',
    'public.record_supplier_payable(uuid,uuid,numeric,numeric,text,date,text,text,uuid)',
    'public.record_supplier_payment(uuid,uuid,numeric,text,text,text,uuid)',
    'public.list_supplier_payable_balances(uuid)'
  ] loop
    if to_regprocedure(fn) is null then
      raise exception 'SMOKE FAIL: U4a RPC % missing', fn;
    end if;
    if has_function_privilege('anon', fn, 'execute') then
      raise exception 'SMOKE FAIL: anon can execute U4a owner RPC %', fn;
    end if;
  end loop;
  if pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
       not like '%Credit limit exceeded%' then
    raise exception 'SMOKE FAIL: sale wrapper lost the khaata limit check';
  end if;
  raise notice 'SMOKE PASS: U4a khaata payables';
end $$;

-- U4b 2026-12-20: wholesale/pack/variants/billing (20261220190000).
do $$
declare fn text;
begin
  foreach fn in array array[
    'public.set_product_trade_fields(uuid,uuid,numeric,text,numeric,numeric,text)',
    'public.save_product_variant(uuid,uuid,uuid,uuid,text,text,text,numeric,numeric,numeric,boolean)',
    'public.set_customer_price_tier(uuid,uuid,text)',
    'public.create_platform_invoice(uuid,numeric,date,date,date,text,uuid)',
    'public.list_platform_invoices(uuid)'
  ] loop
    if to_regprocedure(fn) is null then
      raise exception 'SMOKE FAIL: U4b RPC % missing', fn;
    end if;
    if has_function_privilege('anon', fn, 'execute') then
      raise exception 'SMOKE FAIL: anon can execute U4b owner RPC %', fn;
    end if;
  end loop;
  if pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)
       not like '%customer_product_prices%' then
    raise exception 'SMOKE FAIL: sale base lost customer override pricing';
  end if;
  if 'khaata' = any (app.plan_modules('starter')) then
    raise exception 'SMOKE FAIL: khaata leaked into starter plan';
  end if;
  raise notice 'SMOKE PASS: U4b wholesale variants billing';
end $$;

-- Batch A 2026-12-23: returns + khaata fixes (20261223000000). The
-- executed sale/return/khaata proof is supabase/ci/money-chain-e2e.sql,
-- run right after this file by scripts/ci-replay-migrations.sh.
do $$
begin
  if (select count(*) from pg_constraint
      where conname in (
        'transactions_money_sign_aware',
        'transaction_items_money_sign_aware',
        'payments_amount_sign_aware')
        and convalidated) <> 3 then
    raise exception 'SMOKE FAIL: Batch A sign-aware constraints missing or NOT VALID';
  end if;
  if exists (
    select 1 from pg_constraint
    where conname in (
      'transactions_money_nonnegative',
      'transaction_items_money_nonnegative',
      'payments_amount_nonnegative')
  ) then
    raise exception 'SMOKE FAIL: old S4 nonnegative constraints still present';
  end if;
  if to_regprocedure('app.post_return_credit_to_khaata(uuid,uuid)') is null then
    raise exception 'SMOKE FAIL: app.post_return_credit_to_khaata missing';
  end if;
  if exists (
    select 1 from pg_trigger
    where tgname = 'apply_return_credit_to_khaata'
      and tgrelid = 'public.transaction_returns'::regclass
  ) then
    raise exception 'SMOKE FAIL: old return-to-khaata insert trigger still present';
  end if;
  raise notice 'SMOKE PASS: Batch A returns/khaata';
end $$;
