-- Batch S1 money recovery acceptance test.
--
-- Run in the Supabase SQL editor on STAGING after applying
-- 20261220100000_money_recovery_late_sync_and_return_idempotency.sql.
-- Everything runs inside one transaction that is rolled back at the end, so
-- no fixture, sale or return survives. It borrows the first active shop
-- (its tax rate is changed mid-test and restored by the rollback) and builds
-- its own cashier/manager terminals, shifts and products. Every case prints
-- a PASS notice; any failure raises and aborts the whole script.
--
-- Cases: normal open-shift sale unflagged; reversed-order multi-line sale
-- processed in product_id order; late sale accepted onto a closed shift
-- with flag and the closed shift row untouched; idempotent retry after
-- close; another member's shift still rejected; keyed return; keyed return
-- retry returns the original refund with one restock; same key on a
-- different receipt rejected; legacy unkeyed return still works; invalid
-- and inconsistent keys rejected; keyed replay still works after the
-- manager shift closes, while a brand-new return then is rejected.

begin;

do $$
declare
  test_store_id uuid;
  test_branch_id uuid;
  cashier_member_id uuid;
  manager_member_id uuid;
  cashier_device_id uuid;
  manager_device_id uuid;
  cashier_shift_id uuid;
  manager_shift_id uuid;
  product_a_id uuid;
  product_b_id uuid;
  first_product_id uuid;
  second_product_id uuid;
  cashier_token text := 's1-test-cashier-token';
  manager_token text := 's1-test-manager-token';
  sale_id uuid;
  retry_id uuid;
  late_sale_id uuid;
  return_item_id uuid;
  return_result jsonb;
  replay_result jsonb;
  return_key uuid := '11111111-1111-4111-8111-111111111111';
  observed numeric;
  observed_flag boolean;
  observed_text text;
begin
  select store_row.id
  into test_store_id
  from public.stores store_row
  join public.platform_clients client_row
    on client_row.store_id = store_row.id
    and client_row.is_active = true
    and (client_row.trial_ends_at is null or client_row.trial_ends_at >= now())
  order by store_row.created_at
  limit 1;

  if test_store_id is null then
    raise exception 'No active shop found: provision a test shop on staging first';
  end if;

  test_branch_id := app.default_store_branch(test_store_id);
  update public.stores set tax_rate = 0 where id = test_store_id;

  insert into public.store_members (store_id, name, role)
  values (test_store_id, 'S1 Test Cashier', 'cashier')
  returning id into cashier_member_id;
  insert into public.store_members (store_id, name, role)
  values (test_store_id, 'S1 Test Manager', 'manager')
  returning id into manager_member_id;
  insert into public.store_member_branches (store_id, branch_id, member_id)
  values
    (test_store_id, test_branch_id, cashier_member_id),
    (test_store_id, test_branch_id, manager_member_id);

  insert into public.cashier_terminal_devices (store_id, branch_id, label, token_hash)
  values (test_store_id, test_branch_id, 'S1 Test Terminal 1',
    encode(extensions.digest('s1-test-device-1', 'sha256'), 'hex'))
  returning id into cashier_device_id;
  insert into public.cashier_terminal_devices (store_id, branch_id, label, token_hash)
  values (test_store_id, test_branch_id, 'S1 Test Terminal 2',
    encode(extensions.digest('s1-test-device-2', 'sha256'), 'hex'))
  returning id into manager_device_id;

  insert into public.cashier_terminal_sessions
    (store_id, branch_id, device_id, member_id, token_hash, expires_at)
  values
    (test_store_id, test_branch_id, cashier_device_id, cashier_member_id,
      encode(extensions.digest(cashier_token, 'sha256'), 'hex'), now() + interval '1 day'),
    (test_store_id, test_branch_id, manager_device_id, manager_member_id,
      encode(extensions.digest(manager_token, 'sha256'), 'hex'), now() + interval '1 day');

  insert into public.cash_shifts (store_id, branch_id, device_id, member_id, opening_float, status)
  values (test_store_id, test_branch_id, cashier_device_id, cashier_member_id, 0, 'open')
  returning id into cashier_shift_id;
  insert into public.cash_shifts (store_id, branch_id, device_id, member_id, opening_float, status)
  values (test_store_id, test_branch_id, manager_device_id, manager_member_id, 0, 'open')
  returning id into manager_shift_id;

  insert into public.products (store_id, name, sku, price, cost, stock)
  values (test_store_id, 'S1 Test Product A', 'S1-A', 1000, 500, 100)
  returning id into product_a_id;
  insert into public.products (store_id, name, sku, price, cost, stock)
  values (test_store_id, 'S1 Test Product B', 'S1-B', 2000, 900, 100)
  returning id into product_b_id;
  update public.branch_inventory set quantity = 100
  where branch_id = test_branch_id
    and product_id in (product_a_id, product_b_id);

  -- Payload builder kept in pg_temp so each case states only its lines/totals.
  execute $fn$
    create or replace function pg_temp.s1_sale(
      p_store uuid, p_branch uuid, p_shift uuid, p_local text,
      p_items jsonb, p_total numeric
    ) returns jsonb language sql as $body$
      select jsonb_build_object(
        'storeId', p_store,
        'branchId', p_branch,
        'cashShiftId', p_shift,
        'localId', p_local,
        'transactionNumber', 'S1-' || p_local,
        'items', p_items,
        'totals', jsonb_build_object(
          'subtotal', p_total, 'discount', 0, 'tax', 0,
          'roundingAdjustment', 0, 'total', p_total
        ),
        'payments', jsonb_build_array(jsonb_build_object(
          'method', 'cash', 'amount', p_total
        ))
      )
    $body$
  $fn$;

  -- 1. Normal open-shift sale is not flagged late.
  sale_id := public.record_offline_transaction(
    pg_temp.s1_sale(test_store_id, test_branch_id, cashier_shift_id, 's1-1',
      jsonb_build_array(jsonb_build_object(
        'productId', product_a_id, 'quantity', 5, 'unitPrice', 1000)),
      5000),
    cashier_token);
  select late_shift_sync into observed_flag
  from public.transactions where id = sale_id;
  if observed_flag then
    raise exception 'FAIL 1: open-shift sale flagged late';
  end if;
  raise notice 'PASS 1 open-shift sale unflagged';

  -- 2. Lines sent in reverse product_id order are processed sorted
  --    (deterministic lock order). Transaction items are inserted in
  --    processing order, so ctid order shows the sorted sequence.
  first_product_id := least(product_a_id, product_b_id);
  second_product_id := greatest(product_a_id, product_b_id);
  perform public.record_offline_transaction(
    pg_temp.s1_sale(test_store_id, test_branch_id, cashier_shift_id, 's1-2',
      jsonb_build_array(
        jsonb_build_object('productId', second_product_id, 'quantity', 1,
          'unitPrice', case when second_product_id = product_a_id then 1000 else 2000 end),
        jsonb_build_object('productId', first_product_id, 'quantity', 1,
          'unitPrice', case when first_product_id = product_a_id then 1000 else 2000 end)
      ),
      3000),
    cashier_token);
  select item.product_id into first_product_id
  from public.transaction_items item
  join public.transactions txn on txn.id = item.transaction_id
  where txn.store_id = test_store_id and txn.local_id = 's1-2'
  order by item.ctid
  limit 1;
  if first_product_id <> least(product_a_id, product_b_id) then
    raise exception 'FAIL 2: first processed line was %, expected smallest product_id', first_product_id;
  end if;
  raise notice 'PASS 2 sale lines processed in product_id order';

  -- Close the cashier shift the way close_cash_shift leaves it.
  update public.cash_shifts
  set status = 'closed', closed_at = now(),
      expected_cash = 8000, counted_cash = 8000, variance = 0
  where id = cashier_shift_id;

  -- 3. A sale queued against the now-closed shift syncs as flagged late
  --    sync; the closed shift row is not mutated.
  late_sale_id := public.record_offline_transaction(
    pg_temp.s1_sale(test_store_id, test_branch_id, cashier_shift_id, 's1-3',
      jsonb_build_array(jsonb_build_object(
        'productId', product_a_id, 'quantity', 2, 'unitPrice', 1000)),
      2000),
    cashier_token);
  select late_shift_sync, metadata ->> 'lateShiftSync'
  into observed_flag, observed_text
  from public.transactions where id = late_sale_id;
  if not observed_flag or observed_text <> 'true' then
    raise exception 'FAIL 3: late sale flag % metadata %', observed_flag, observed_text;
  end if;
  select expected_cash into observed from public.cash_shifts where id = cashier_shift_id;
  if observed <> 8000 then
    raise exception 'FAIL 3: closed shift expected_cash mutated to %', observed;
  end if;
  select stock into observed from public.products where id = product_a_id;
  if observed <> 100 - 5 - 1 - 2 then
    raise exception 'FAIL 3: product A stock %, expected 92', observed;
  end if;
  raise notice 'PASS 3 late sale accepted on closed shift, flagged, shift untouched';

  -- 4. Retry of the late sale returns the same transaction, stock moves once.
  retry_id := public.record_offline_transaction(
    pg_temp.s1_sale(test_store_id, test_branch_id, cashier_shift_id, 's1-3',
      jsonb_build_array(jsonb_build_object(
        'productId', product_a_id, 'quantity', 2, 'unitPrice', 1000)),
      2000),
    cashier_token);
  select stock into observed from public.products where id = product_a_id;
  if retry_id <> late_sale_id or observed <> 92 then
    raise exception 'FAIL 4: retry id % vs %, stock %', retry_id, late_sale_id, observed;
  end if;
  raise notice 'PASS 4 late sale retry idempotent';

  -- 5. Another member/terminal's shift is still rejected for this cashier.
  begin
    perform public.record_offline_transaction(
      pg_temp.s1_sale(test_store_id, test_branch_id, manager_shift_id, 's1-5',
        jsonb_build_array(jsonb_build_object(
          'productId', product_a_id, 'quantity', 1, 'unitPrice', 1000)),
        1000),
      cashier_token);
    raise exception 'FAIL 5: sale on another member''s shift was accepted';
  exception when others then
    if sqlerrm not like '%Cash shift is not open%' then raise; end if;
  end;
  raise notice 'PASS 5 foreign shift still rejected';

  -- 6. Keyed return of 2 from case 1 (sold 5, stock now 92 -> 94).
  select item.id into return_item_id
  from public.transaction_items item
  where item.transaction_id = sale_id and item.product_id = product_a_id;
  return_result := public.process_pos_return(
    test_store_id, sale_id,
    jsonb_build_array(jsonb_build_object(
      'originalTransactionItemId', return_item_id,
      'quantity', 2, 'restock', true, 'clientReturnId', return_key)),
    'cash', 'S1 test return', manager_token);
  if (return_result ->> 'refundAmount')::numeric <> 2000 then
    raise exception 'FAIL 6: refund %, expected 2000', return_result ->> 'refundAmount';
  end if;
  select stock into observed from public.products where id = product_a_id;
  if observed <> 94 then
    raise exception 'FAIL 6: stock after return %, expected 94', observed;
  end if;
  raise notice 'PASS 6 keyed return refunded and restocked once';

  -- 7. Retry with the same key returns the original result, no second
  --    refund or restock, exactly one keyed return row.
  replay_result := public.process_pos_return(
    test_store_id, sale_id,
    jsonb_build_array(jsonb_build_object(
      'originalTransactionItemId', return_item_id,
      'quantity', 2, 'restock', true, 'clientReturnId', return_key)),
    'cash', 'S1 test return', manager_token);
  if replay_result ->> 'id' <> return_result ->> 'id'
    or (replay_result ->> 'idempotentReplay')::boolean is not true then
    raise exception 'FAIL 7: replay result %', replay_result;
  end if;
  select stock into observed from public.products where id = product_a_id;
  if observed <> 94 then
    raise exception 'FAIL 7: stock after replay %, expected 94', observed;
  end if;
  select count(*) into observed
  from public.transaction_returns
  where store_id = test_store_id and client_return_id = return_key;
  if observed <> 1 then
    raise exception 'FAIL 7: % keyed return rows, expected 1', observed;
  end if;
  raise notice 'PASS 7 keyed return retry is an idempotent replay';

  -- 8. The same key against a different receipt is rejected.
  begin
    perform public.process_pos_return(
      test_store_id, late_sale_id,
      jsonb_build_array(jsonb_build_object(
        'originalTransactionItemId', return_item_id,
        'quantity', 1, 'restock', true, 'clientReturnId', return_key)),
      'cash', 'S1 test return', manager_token);
    raise exception 'FAIL 8: key reuse on another receipt was accepted';
  exception when others then
    if sqlerrm not like '%already used for a different receipt%' then raise; end if;
  end;
  raise notice 'PASS 8 key reuse on another receipt rejected';

  -- 9. Legacy unkeyed return still works (older frontend).
  perform public.process_pos_return(
    test_store_id, sale_id,
    jsonb_build_array(jsonb_build_object(
      'originalTransactionItemId', return_item_id,
      'quantity', 1, 'restock', true)),
    'cash', 'S1 legacy return', manager_token);
  select stock into observed from public.products where id = product_a_id;
  if observed <> 95 then
    raise exception 'FAIL 9: stock after legacy return %, expected 95', observed;
  end if;
  raise notice 'PASS 9 legacy unkeyed return still works';

  -- 10. Invalid and inconsistent keys are rejected before any write.
  begin
    perform public.process_pos_return(
      test_store_id, sale_id,
      jsonb_build_array(jsonb_build_object(
        'originalTransactionItemId', return_item_id,
        'quantity', 1, 'restock', true, 'clientReturnId', 'not-a-uuid')),
      'cash', 'S1 test return', manager_token);
    raise exception 'FAIL 10: invalid key was accepted';
  exception when others then
    if sqlerrm not like '%idempotency key is invalid%' then raise; end if;
  end;
  begin
    perform public.process_pos_return(
      test_store_id, sale_id,
      jsonb_build_array(
        jsonb_build_object('originalTransactionItemId', return_item_id,
          'quantity', 1, 'restock', true, 'clientReturnId', return_key),
        jsonb_build_object('originalTransactionItemId', return_item_id,
          'quantity', 1, 'restock', true,
          'clientReturnId', '22222222-2222-4222-8222-222222222222')),
      'cash', 'S1 test return', manager_token);
    raise exception 'FAIL 10: inconsistent keys were accepted';
  exception when others then
    if sqlerrm not like '%inconsistent%' then raise; end if;
  end;
  raise notice 'PASS 10 invalid/inconsistent keys rejected';

  -- 11. After the manager shift closes, replaying the committed keyed
  --     return still returns its result, but a brand-new return is
  --     rejected exactly as before S1.
  update public.cash_shifts
  set status = 'closed', closed_at = now()
  where id = manager_shift_id;
  replay_result := public.process_pos_return(
    test_store_id, sale_id,
    jsonb_build_array(jsonb_build_object(
      'originalTransactionItemId', return_item_id,
      'quantity', 2, 'restock', true, 'clientReturnId', return_key)),
    'cash', 'S1 test return', manager_token);
  if replay_result ->> 'id' <> return_result ->> 'id' then
    raise exception 'FAIL 11: replay after manager close returned %', replay_result;
  end if;
  begin
    perform public.process_pos_return(
      test_store_id, sale_id,
      jsonb_build_array(jsonb_build_object(
        'originalTransactionItemId', return_item_id,
        'quantity', 1, 'restock', true,
        'clientReturnId', '33333333-3333-4333-8333-333333333333')),
      'cash', 'S1 test return', manager_token);
    raise exception 'FAIL 11: new return without open manager shift was accepted';
  exception when others then
    if sqlerrm not like '%open manager cash shift%' then raise; end if;
  end;
  raise notice 'PASS 11 replay after close works, new return still needs open shift';

  raise notice 'ALL S1 MONEY RECOVERY CASES PASSED';
end;
$$;

rollback;
