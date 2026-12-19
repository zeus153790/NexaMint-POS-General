-- Whole-kyat rounding acceptance test.
--
-- Run in the Supabase SQL editor on STAGING after applying
-- 20261219000000_add_whole_kyat_rounding.sql and the save_open_order
-- hotfix 20261219000001_fix_save_open_order_ambiguous_columns.sql and
-- hotfix 2 20261219000002_fix_ambiguous_column_references.sql
-- (without hotfix 1, case 12 fails with ERROR 42702: save_open_order's
-- OUT parameters collide with open_orders columns in its RETURNING
-- clauses -- a pre-existing bug from 20261212000000. Without hotfix 2,
-- case 14 fails the same way in the returns layer, case 16 in
-- list_open_order_events, and case 18 in revoke_cashier_terminal_device;
-- all three are pre-existing ambiguity bugs found by a full RPC audit). Everything runs inside one
-- transaction that is rolled back at the end, so no fixture or sale survives.
-- It borrows the first active shop (its tax rate is changed mid-test and
-- restored by the rollback) and builds its own cashier/manager terminals,
-- shifts and products. Every case prints a PASS notice; any failure raises
-- and aborts the whole script.
--
-- Cases: rounded-down sale, half-up sale, legacy fractional sale without a
-- roundingAdjustment field, idempotent retry, adjustment > 0.5 rejected,
-- shaved total rejected, payment mismatch rejected, cashier discount gate,
-- manager discount with rounding, trusted-tax rounding, wrong tax rejected,
-- held order at rounded and legacy totals, held-order update (the
-- UPDATE ... RETURNING path), held-order checkout, full return
-- refunding exactly the paid whole-kyat total, partial returns
-- allocating the adjustment cumulatively, open-order history listing,
-- customer-attributed sale + return, and terminal-device revocation
-- (the last three prove hotfix 2's ambiguity fixes).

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
  product_down_id uuid;   -- 1000.40 -> rounds down to 1000
  product_half_id uuid;   -- 1000.50 -> rounds half up to 1001
  cashier_token text := 'whole-kyat-test-cashier-token';
  manager_token text := 'whole-kyat-test-manager-token';
  sale_id uuid;
  retry_id uuid;
  held_order_id uuid;
  return_item_id uuid;
  return_result jsonb;
  observed numeric;
  test_customer_id uuid;
  spare_device_id uuid;
  store_owner_id uuid;
  event_count integer;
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
  values (test_store_id, 'Whole Kyat Test Cashier', 'cashier')
  returning id into cashier_member_id;
  insert into public.store_members (store_id, name, role)
  values (test_store_id, 'Whole Kyat Test Manager', 'manager')
  returning id into manager_member_id;
  insert into public.store_member_branches (store_id, branch_id, member_id)
  values
    (test_store_id, test_branch_id, cashier_member_id),
    (test_store_id, test_branch_id, manager_member_id);

  insert into public.cashier_terminal_devices (store_id, branch_id, label, token_hash)
  values (test_store_id, test_branch_id, 'Whole Kyat Test Terminal 1',
    encode(extensions.digest('whole-kyat-test-device-1', 'sha256'), 'hex'))
  returning id into cashier_device_id;
  insert into public.cashier_terminal_devices (store_id, branch_id, label, token_hash)
  values (test_store_id, test_branch_id, 'Whole Kyat Test Terminal 2',
    encode(extensions.digest('whole-kyat-test-device-2', 'sha256'), 'hex'))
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
  values (test_store_id, 'Whole Kyat Test Down', 'WKRT-DOWN', 1000.40, 500, 100)
  returning id into product_down_id;
  insert into public.products (store_id, name, sku, price, cost, stock)
  values (test_store_id, 'Whole Kyat Test Half', 'WKRT-HALF', 1000.50, 500, 100)
  returning id into product_half_id;
  update public.branch_inventory set quantity = 100
  where branch_id = test_branch_id
    and product_id in (product_down_id, product_half_id);

  -- Payload builder kept in pg_temp so each case states only its totals.
  execute $fn$
    create or replace function pg_temp.wkrt_sale(
      p_store uuid, p_branch uuid, p_shift uuid, p_local text, p_product uuid,
      p_quantity numeric, p_unit_price numeric, p_subtotal numeric,
      p_discount numeric, p_tax numeric, p_adjustment numeric,
      p_total numeric, p_payment numeric, p_open_order uuid default null
    ) returns jsonb language sql as $body$
      select jsonb_build_object(
        'storeId', p_store,
        'branchId', p_branch,
        'cashShiftId', p_shift,
        'localId', p_local,
        'transactionNumber', 'WKRT-' || p_local,
        'openOrderId', p_open_order,
        'items', jsonb_build_array(jsonb_build_object(
          'lineId', p_product::text || ':base',
          'productId', p_product,
          'quantity', p_quantity,
          'unitPrice', p_unit_price
        )),
        'totals', jsonb_build_object(
          'subtotal', p_subtotal,
          'discount', p_discount,
          'tax', p_tax,
          'roundingAdjustment', p_adjustment,
          'total', p_total
        ),
        'payments', jsonb_build_array(jsonb_build_object(
          'method', 'cash', 'amount', p_payment
        ))
      )
    $body$
  $fn$;

  -- 1. New terminal, rounds down: 1000.40 - 0.40 = 1000.
  sale_id := public.record_offline_transaction(
    pg_temp.wkrt_sale(test_store_id, test_branch_id, cashier_shift_id, 'wkrt-1',
      product_down_id, 1, 1000.40, 1000.40, 0, 0, -0.40, 1000, 1000),
    cashier_token);
  select rounding_adjustment into observed from public.transactions where id = sale_id;
  if observed <> -0.40 then
    raise exception 'FAIL 1: stored rounding_adjustment %, expected -0.40', observed;
  end if;
  raise notice 'PASS 1 rounded-down sale stored adjustment -0.40';

  -- 2. Idempotent retry of case 1 returns the same sale, stock moves once.
  retry_id := public.record_offline_transaction(
    pg_temp.wkrt_sale(test_store_id, test_branch_id, cashier_shift_id, 'wkrt-1',
      product_down_id, 1, 1000.40, 1000.40, 0, 0, -0.40, 1000, 1000),
    cashier_token);
  select stock into observed from public.products where id = product_down_id;
  if retry_id <> sale_id or observed <> 99 then
    raise exception 'FAIL 2: retry id % vs %, stock %', retry_id, sale_id, observed;
  end if;
  raise notice 'PASS 2 idempotent retry';

  -- 3. Half up: 1000.50 + 0.50 = 1001.
  perform public.record_offline_transaction(
    pg_temp.wkrt_sale(test_store_id, test_branch_id, cashier_shift_id, 'wkrt-3',
      product_half_id, 1, 1000.50, 1000.50, 0, 0, 0.50, 1001, 1001),
    cashier_token);
  raise notice 'PASS 3 half-up sale';

  -- 4. Legacy terminal: exact fractional total, no roundingAdjustment.
  sale_id := public.record_offline_transaction(
    pg_temp.wkrt_sale(test_store_id, test_branch_id, cashier_shift_id, 'wkrt-4',
      product_down_id, 1, 1000.40, 1000.40, 0, 0, null, 1000.40, 1000.40),
    cashier_token);
  select rounding_adjustment into observed from public.transactions where id = sale_id;
  if observed <> 0 then
    raise exception 'FAIL 4: legacy adjustment %, expected 0', observed;
  end if;
  raise notice 'PASS 4 legacy fractional sale still syncs';

  -- 5. Adjustment above 0.5 must be rejected.
  begin
    perform public.record_offline_transaction(
      pg_temp.wkrt_sale(test_store_id, test_branch_id, cashier_shift_id, 'wkrt-5',
        product_down_id, 1, 1000.40, 1000.40, 0, 0, 0.60, 1001, 1001),
      cashier_token);
    raise exception 'FAIL 5: adjustment 0.60 was accepted';
  exception when others then
    if sqlerrm like 'FAIL 5%' then raise; end if;
    raise notice 'PASS 5 adjustment > 0.5 rejected: %', sqlerrm;
  end;

  -- 6. Shaved total (neither identity) must be rejected.
  begin
    perform public.record_offline_transaction(
      pg_temp.wkrt_sale(test_store_id, test_branch_id, cashier_shift_id, 'wkrt-6',
        product_down_id, 1, 1000.40, 1000.40, 0, 0, -1.40, 999, 999),
      cashier_token);
    raise exception 'FAIL 6: shaved total was accepted';
  exception when others then
    if sqlerrm like 'FAIL 6%' then raise; end if;
    raise notice 'PASS 6 shaved total rejected: %', sqlerrm;
  end;

  -- 7. Payments must still sum to the (rounded) total.
  begin
    perform public.record_offline_transaction(
      pg_temp.wkrt_sale(test_store_id, test_branch_id, cashier_shift_id, 'wkrt-7',
        product_down_id, 1, 1000.40, 1000.40, 0, 0, -0.40, 1000, 999),
      cashier_token);
    raise exception 'FAIL 7: payment mismatch was accepted';
  exception when others then
    if sqlerrm like 'FAIL 7%' then raise; end if;
    raise notice 'PASS 7 payment mismatch rejected: %', sqlerrm;
  end;

  -- 8. Cashier discount gate still enforced with rounded totals.
  begin
    perform public.record_offline_transaction(
      pg_temp.wkrt_sale(test_store_id, test_branch_id, cashier_shift_id, 'wkrt-8',
        product_down_id, 1, 1000.40, 1000.40, 100, 0, -0.40, 900, 900),
      cashier_token);
    raise exception 'FAIL 8: cashier discount was accepted';
  exception when others then
    if sqlerrm like 'FAIL 8%' then raise; end if;
    raise notice 'PASS 8 cashier discount rejected: %', sqlerrm;
  end;

  -- 9. Manager discount with rounding: 1000.40 - 100 - 0.40 = 900.
  perform public.record_offline_transaction(
    pg_temp.wkrt_sale(test_store_id, test_branch_id, manager_shift_id, 'wkrt-9',
      product_down_id, 1, 1000.40, 1000.40, 100, 0, -0.40, 900, 900),
    manager_token);
  raise notice 'PASS 9 manager discount with rounding';

  -- 10. Trusted tax: 5% of 1000.40 = 50.02 -> tax 50, total rounds to 1050.
  update public.stores set tax_rate = 0.05 where id = test_store_id;
  perform public.record_offline_transaction(
    pg_temp.wkrt_sale(test_store_id, test_branch_id, cashier_shift_id, 'wkrt-10',
      product_down_id, 1, 1000.40, 1000.40, 0, 50, -0.40, 1050, 1050),
    cashier_token);
  raise notice 'PASS 10 taxed rounded sale';

  -- 11. Wrong tax is still rejected even with a consistent adjustment.
  begin
    perform public.record_offline_transaction(
      pg_temp.wkrt_sale(test_store_id, test_branch_id, cashier_shift_id, 'wkrt-11',
        product_down_id, 1, 1000.40, 1000.40, 0, 49, -0.40, 1049, 1049),
      cashier_token);
    raise exception 'FAIL 11: wrong tax was accepted';
  exception when others then
    if sqlerrm like 'FAIL 11%' then raise; end if;
    raise notice 'PASS 11 wrong tax rejected: %', sqlerrm;
  end;
  update public.stores set tax_rate = 0 where id = test_store_id;

  -- 12. Held order at the rounded total (current frontend sends no
  --     roundingAdjustment for open orders), then checkout against it.
  insert into public.store_modules (store_id, module_key, is_enabled)
  values (test_store_id, 'open_orders', true)
  on conflict (store_id, module_key) do update set is_enabled = true;

  select saved.id into held_order_id
  from public.save_open_order(test_store_id, null, null, jsonb_build_object(
    'localId', 'wkrt-held-1',
    'branchId', test_branch_id,
    'status', 'held',
    'items', jsonb_build_array(jsonb_build_object(
      'lineId', product_down_id::text || ':base',
      'productId', product_down_id,
      'quantity', 1,
      'unitPrice', 1000.40
    )),
    'subtotal', 1000.40, 'discount', 0, 'tax', 0, 'total', 1000
  ), cashier_token) saved;
  raise notice 'PASS 12a held order at rounded total';

  -- 12c. Update the same held order (exercises UPDATE ... version =
  --      version + 1 ... where id = ... returning id, order_number,
  --      version, status -- the other ambiguous-column site fixed by
  --      20261219000001). Same items/totals, new customer name.
  select saved.version into observed
  from public.save_open_order(test_store_id, held_order_id, 1, jsonb_build_object(
    'localId', 'wkrt-held-1',
    'branchId', test_branch_id,
    'status', 'held',
    'customerName', 'Whole Kyat Test Customer',
    'items', jsonb_build_array(jsonb_build_object(
      'lineId', product_down_id::text || ':base',
      'productId', product_down_id,
      'quantity', 1,
      'unitPrice', 1000.40
    )),
    'subtotal', 1000.40, 'discount', 0, 'tax', 0, 'total', 1000
  ), cashier_token) saved;
  if observed <> 2 then
    raise exception 'FAIL 12c: updated held order version %, expected 2', observed;
  end if;
  raise notice 'PASS 12c held order update returns version 2';

  perform public.record_offline_transaction(
    pg_temp.wkrt_sale(test_store_id, test_branch_id, cashier_shift_id, 'wkrt-12',
      product_down_id, 1, 1000.40, 1000.40, 0, 0, -0.40, 1000, 1000, held_order_id),
    cashier_token);
  raise notice 'PASS 12b held-order checkout at rounded total';

  -- 13. Held order at a legacy fractional total still saves.
  perform public.save_open_order(test_store_id, null, null, jsonb_build_object(
    'localId', 'wkrt-held-2',
    'branchId', test_branch_id,
    'status', 'held',
    'items', jsonb_build_array(jsonb_build_object(
      'lineId', product_down_id::text || ':base',
      'productId', product_down_id,
      'quantity', 1,
      'unitPrice', 1000.40
    )),
    'subtotal', 1000.40, 'discount', 0, 'tax', 0, 'total', 1000.40
  ), cashier_token);
  raise notice 'PASS 13 held order at legacy total';

  -- 14. Full return of case 1 refunds exactly the 1000 paid, not 1000.40.
  select id into sale_id from public.transactions
  where store_id = test_store_id and local_id = 'wkrt-1';
  select id into return_item_id from public.transaction_items
  where transaction_id = sale_id limit 1;
  return_result := public.process_pos_return(
    test_store_id, sale_id,
    jsonb_build_array(jsonb_build_object(
      'originalTransactionItemId', return_item_id, 'quantity', 1, 'restock', true)),
    'cash', 'Whole-kyat rounding test', manager_token);
  if (return_result ->> 'refundAmount')::numeric <> 1000
    or (return_result ->> 'roundingRefund')::numeric <> -0.40 then
    raise exception 'FAIL 14: full return refund %, rounding %',
      return_result ->> 'refundAmount', return_result ->> 'roundingRefund';
  end if;
  raise notice 'PASS 14 full return refunds exactly the paid total';

  -- 15. Partial returns allocate the adjustment cumulatively:
  --     2 x 1000.40 = 2000.80, adjustment +0.20, paid 2001.
  --     Each single-item return refunds 1000.40 + 0.10 = 1000.50.
  sale_id := public.record_offline_transaction(
    pg_temp.wkrt_sale(test_store_id, test_branch_id, cashier_shift_id, 'wkrt-15',
      product_down_id, 2, 1000.40, 2000.80, 0, 0, 0.20, 2001, 2001),
    cashier_token);
  select id into return_item_id from public.transaction_items
  where transaction_id = sale_id limit 1;

  return_result := public.process_pos_return(
    test_store_id, sale_id,
    jsonb_build_array(jsonb_build_object(
      'originalTransactionItemId', return_item_id, 'quantity', 1, 'restock', true)),
    'cash', 'Whole-kyat rounding test', manager_token);
  if (return_result ->> 'refundAmount')::numeric <> 1000.50 then
    raise exception 'FAIL 15a: first partial refund %', return_result ->> 'refundAmount';
  end if;
  raise notice 'PASS 15a first partial return allocates half the adjustment';

  return_result := public.process_pos_return(
    test_store_id, sale_id,
    jsonb_build_array(jsonb_build_object(
      'originalTransactionItemId', return_item_id, 'quantity', 1, 'restock', true)),
    'cash', 'Whole-kyat rounding test', manager_token);
  if (return_result ->> 'refundAmount')::numeric <> 1000.50 then
    raise exception 'FAIL 15b: second partial refund %', return_result ->> 'refundAmount';
  end if;
  raise notice 'PASS 15b partial returns reconcile to the paid total';

  -- 16. Open-order history (hotfix 2): list_open_order_events used to fail
  --     with ERROR 42702 (OUT id vs open_orders.id) after auth checks.
  --     Manager terminal path; the held order from case 12 has events.
  select count(*) into event_count
  from public.list_open_order_events(test_store_id, held_order_id, manager_token);
  if event_count < 1 then
    raise exception 'FAIL 16: expected open-order events, got %', event_count;
  end if;
  raise notice 'PASS 16 open-order history lists % events', event_count;

  -- 17. Customer-attributed sale + return: exercises the customer
  --     attribution wrappers on both chains (sale payload customerId and
  --     the return wrapper copying customer attribution), on top of the
  --     hotfix-2 returns layer.
  insert into public.customers (store_id, name, phone)
  values (test_store_id, 'Whole Kyat Test Customer', '09000000000')
  returning id into test_customer_id;
  sale_id := public.record_offline_transaction(
    pg_temp.wkrt_sale(test_store_id, test_branch_id, cashier_shift_id, 'wkrt-17',
      product_down_id, 1, 1000.40, 1000.40, 0, 0, -0.40, 1000, 1000)
      || jsonb_build_object('customerId', test_customer_id),
    cashier_token);
  select id into return_item_id from public.transaction_items
  where transaction_id = sale_id limit 1;
  return_result := public.process_pos_return(
    test_store_id, sale_id,
    jsonb_build_array(jsonb_build_object(
      'originalTransactionItemId', return_item_id, 'quantity', 1, 'restock', true)),
    'cash', 'Whole-kyat rounding test', manager_token);
  if (return_result ->> 'refundAmount')::numeric <> 1000 then
    raise exception 'FAIL 17: customer return refund %', return_result ->> 'refundAmount';
  end if;
  select count(*) into event_count
  from public.transactions transaction_row
  where transaction_row.store_id = test_store_id
    and transaction_row.customer_id = test_customer_id
    and coalesce(transaction_row.metadata ->> 'source', '') = 'return';
  if event_count < 1 then
    raise exception 'FAIL 17: return transaction missing customer attribution';
  end if;
  raise notice 'PASS 17 customer-attributed sale and return';

  -- 18. Terminal-device revocation (hotfix 2): the UPDATE used to fail
  --     with ERROR 42702 (OUT id vs cashier_terminal_devices.id), leaving
  --     the device and its sessions active. Owner-only RPC, so impersonate
  --     the shop owner for this case (local to this transaction).
  insert into public.cashier_terminal_devices (store_id, branch_id, label, token_hash)
  values (test_store_id, test_branch_id, 'Whole Kyat Test Spare Terminal',
    encode(extensions.digest('whole-kyat-test-device-spare', 'sha256'), 'hex'))
  returning id into spare_device_id;
  select store_row.owner_user_id into store_owner_id
  from public.stores store_row where store_row.id = test_store_id;
  perform set_config('request.jwt.claim.sub', store_owner_id::text, true);
  perform set_config('request.jwt.claims',
    jsonb_build_object('sub', store_owner_id, 'role', 'authenticated')::text, true);
  select count(*) into event_count
  from public.revoke_cashier_terminal_device(test_store_id, spare_device_id) revoked
  where revoked.id = spare_device_id and revoked.is_active = false;
  if event_count <> 1 then
    raise exception 'FAIL 18: revoke returned % matching inactive rows', event_count;
  end if;
  raise notice 'PASS 18 terminal device revoked';

  raise notice 'ALL WHOLE-KYAT ROUNDING CASES PASSED';
end;
$$;

rollback;
