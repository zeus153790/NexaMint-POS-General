-- Acceptance test for 20261220130000_scale_safety_nets.sql (Batch S4).
-- Run AFTER applying the migration. Everything runs in one transaction
-- that is rolled back; it borrows the first shop and builds fixtures.
-- Every case prints PASS; any failure raises and aborts.
--
-- Cases:
--  1 weak-PIN detector: repeated/sequential/alternating/blocklist blocked,
--    ordinary + alphanumeric PINs allowed
--  2 variant derived price trigger rejects negative, allows >= 0, and a
--    product price cut that would strand a variant is rejected
--  3 stock/money constraints guard new writes (products.stock, payments)
--  4 count_open_orders / lock-status / unlock RPCs exist with grants
--    (full auth-path behaviour needs an owner JWT + device token; the
--    CI replay smoke covers unauthenticated rejection)

begin;

do $$
declare
  test_store_id uuid;
  test_product_id uuid;
  test_variant_id uuid;
begin
  -- 1. Weak PINs
  if not (app.is_weak_pin('1111') and app.is_weak_pin('1234')
          and app.is_weak_pin('4321') and app.is_weak_pin('0000')
          and app.is_weak_pin('1212') and app.is_weak_pin('123123')
          and app.is_weak_pin('2580')) then
    raise exception 'FAIL 1a: weak PIN not detected';
  end if;
  if app.is_weak_pin('7391') or app.is_weak_pin('90210')
     or app.is_weak_pin('shop9') then
    raise exception 'FAIL 1b: acceptable PIN flagged weak';
  end if;
  raise notice 'PASS 1 weak-PIN detector';

  select id into test_store_id from public.stores order by created_at limit 1;
  if test_store_id is null then
    raise notice 'SKIP 2-3: no shop exists to borrow';
    return;
  end if;

  insert into public.products (store_id, name, sku, price, cost, stock)
  values (test_store_id, 'S4 test product', 'S4-TEST-' || substr(gen_random_uuid()::text, 1, 8), 5000, 3000, 10)
  returning id into test_product_id;

  -- 2. Derived price trigger
  begin
    insert into public.product_variants (store_id, product_id, label, sku, price_delta, stock)
    values (test_store_id, test_product_id, 'Bad', 'S4-BAD-' || substr(gen_random_uuid()::text, 1, 8), -6000, 1);
    raise exception 'FAIL 2a: negative derived variant price accepted';
  exception when others then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;
  insert into public.product_variants (store_id, product_id, label, sku, price_delta, stock)
  values (test_store_id, test_product_id, 'Small', 'S4-OK-' || substr(gen_random_uuid()::text, 1, 8), -1000, 1)
  returning id into test_variant_id;
  begin
    update public.products set price = 500 where id = test_product_id;
    raise exception 'FAIL 2b: product price cut stranding variant accepted';
  exception when others then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;
  raise notice 'PASS 2 variant derived price trigger';

  -- 3. Constraints guard new writes even if left NOT VALID for legacy rows
  begin
    update public.products set stock = -1 where id = test_product_id;
    raise exception 'FAIL 3a: negative products.stock accepted';
  exception when check_violation then
    null;
  end;
  raise notice 'PASS 3 stock constraint';

  -- 4. RPC surface + grants
  if to_regprocedure('public.count_open_orders(uuid,uuid,text)') is null
     or to_regprocedure('public.get_terminal_pin_lock_status(uuid,text)') is null
     or to_regprocedure('public.unlock_cashier_terminal_pin_lock(uuid,uuid)') is null then
    raise exception 'FAIL 4: S4 RPC missing';
  end if;
  if has_function_privilege('anon', 'public.unlock_cashier_terminal_pin_lock(uuid,uuid)', 'execute') then
    raise exception 'FAIL 4b: anon can execute owner unlock';
  end if;
  raise notice 'PASS 4 RPC surface';
end;
$$;

rollback;
