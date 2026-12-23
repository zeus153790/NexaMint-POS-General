-- Executed security test (2026-12-23 security audit essential fixes).
-- Ephemeral replay database only (bootstrap stubs + all migrations).
-- NEVER run on a real Supabase project: seeds a fake shop, moves fake money.
--
-- Proves: H1 fresh live sale cannot state a below-catalog price (old
-- queued sale still honoured + flagged), H2 quick-add wrong manager PIN
-- returns null and the lockout increment commits (5 fails lock), H3
-- return cores not client-executable, M1 banked approval dies after
-- expiry + 24h, M3 lock_terminal_session revokes server-side, L1
-- wallet payment-account changes are audit-logged.

do $$
declare
  owner_id constant uuid := 'b1111111-1111-1111-1111-111111111111';
  store_id_value constant uuid := 'b2222222-2222-2222-2222-222222222222';
  branch_id_value constant uuid := 'b3333333-3333-3333-3333-333333333333';
  manager_id constant uuid := 'b4444444-4444-4444-4444-444444444444';
  cashier_id constant uuid := 'b5555555-5555-5555-5555-555555555555';
  device_id_value constant uuid := 'b6666666-6666-6666-6666-666666666666';
  cashier_shift_id constant uuid := 'b7777777-7777-7777-7777-777777777777';
  product_id_value constant uuid := 'b9999999-9999-9999-9999-999999999999';
  quick_product_id constant uuid := 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  cashier_token constant text := 'security-cashier-token';
  manager_pin constant text := '9173';
  sale_id uuid;
  quick_result uuid;
  approval record;
  caught boolean;
  attempts integer;
  locked_until timestamptz;
  fn text;
begin
  -- ------------------------------------------------------------- seed
  insert into auth.users (id, email) values (owner_id, 'owner-sec@test.local');
  insert into public.stores (id, owner_user_id, name, tax_rate)
    values (store_id_value, owner_id, 'Security Test Shop', 0);
  update public.branches set id = branch_id_value, name = 'Main'
    where store_id = store_id_value;
  insert into public.platform_clients (
    store_id, business_name, owner_email, modules, is_active, cashier_pin_hash
  ) values (
    store_id_value, 'Security Test Shop', 'owner-sec@test.local',
    array['manual_sales', 'open_orders', 'customers', 'reports'],
    true, extensions.crypt('7391', extensions.gen_salt('bf'))
  );
  insert into public.store_modules (store_id, module_key, is_enabled)
  select store_id_value, module_key, true
  from unnest(array['manual_sales','open_orders','customers','reports']) as module_key
  on conflict (store_id, module_key) do update set is_enabled = true;
  insert into public.store_members (id, store_id, name, role, pin_code_hash)
    values (manager_id, store_id_value, 'Manager Sec', 'manager',
      extensions.crypt(manager_pin, extensions.gen_salt('bf')));
  insert into public.store_members (id, store_id, name, role, pin_code_hash)
    values (cashier_id, store_id_value, 'Cashier Sec', 'cashier',
      extensions.crypt('4815', extensions.gen_salt('bf')));
  insert into public.store_member_branches (store_id, branch_id, member_id)
    values (store_id_value, branch_id_value, manager_id),
           (store_id_value, branch_id_value, cashier_id);
  insert into public.cashier_terminal_devices (id, store_id, branch_id, label, token_hash)
    values (device_id_value, store_id_value, branch_id_value, 'Till Sec',
      encode(extensions.digest('device-sec', 'sha256'), 'hex'));
  insert into public.cashier_terminal_sessions (
    store_id, branch_id, device_id, member_id, token_hash, expires_at
  ) values
    (store_id_value, branch_id_value, device_id_value, cashier_id,
      encode(extensions.digest(cashier_token, 'sha256'), 'hex'),
      now() + interval '12 hours');
  insert into public.cash_shifts (
    id, store_id, branch_id, device_id, member_id, opening_float, status
  ) values
    (cashier_shift_id, store_id_value, branch_id_value, device_id_value,
      cashier_id, 0, 'open');
  insert into public.products (id, store_id, name, sku, price, cost, stock)
    values (product_id_value, store_id_value, 'Tea', 'TEA-SEC', 1000, 600, 50);
  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
    values (branch_id_value, store_id_value, product_id_value, 50)
    on conflict (branch_id, product_id) do update set quantity = 50;

  -- ---------------- H3: return cores are not client-executable
  foreach fn in array array[
    'public.process_pos_return_base(uuid,uuid,jsonb,text,text,text)',
    'public.get_returnable_transaction_base(uuid,text,text)'
  ] loop
    if to_regprocedure(fn) is not null
      and (has_function_privilege('anon', fn, 'execute')
        or has_function_privilege('authenticated', fn, 'execute')) then
      raise exception 'E2E FAIL H3: client role can execute %', fn;
    end if;
  end loop;
  raise notice 'E2E PASS H3: return cores revoked from client roles';

  -- ---------------- H1: fresh live sale below catalog is blocked
  caught := false;
  begin
    sale_id := public.record_offline_transaction(
      jsonb_build_object(
        'localId', 'sec-fresh-cheap', 'storeId', store_id_value,
        'branchId', branch_id_value, 'cashShiftId', cashier_shift_id,
        'transactionNumber', 'POS-SEC-CHEAP', 'createdAt', now(),
        'items', jsonb_build_array(jsonb_build_object(
          'productId', product_id_value, 'productName', 'Tea',
          'quantity', 1, 'unitPrice', 700)),
        'payments', jsonb_build_array(jsonb_build_object(
          'method', 'cash', 'amount', 700)),
        'totals', jsonb_build_object(
          'subtotal', 700, 'discount', 0, 'tax', 0,
          'roundingAdjustment', 0, 'total', 700)
      ), cashier_token);
  exception when others then
    caught := sqlerrm like '%manager review required%';
  end;
  if not caught then
    raise exception 'E2E FAIL H1: fresh below-catalog sale was not blocked';
  end if;
  raise notice 'E2E PASS H1: fresh below-catalog sale blocked';

  -- Old queued sale (created 1h ago) within the band still settles.
  sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'sec-queued-cheap', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', cashier_shift_id,
      'transactionNumber', 'POS-SEC-QUEUED',
      'createdAt', now() - interval '1 hour',
      'items', jsonb_build_array(jsonb_build_object(
        'productId', product_id_value, 'productName', 'Tea',
        'quantity', 1, 'unitPrice', 800)),
      'payments', jsonb_build_array(jsonb_build_object(
        'method', 'cash', 'amount', 800)),
      'totals', jsonb_build_object(
        'subtotal', 800, 'discount', 0, 'tax', 0,
        'roundingAdjustment', 0, 'total', 800)
    ), cashier_token);
  if sale_id is null then
    raise exception 'E2E FAIL H1: old queued sale did not settle';
  end if;
  raise notice 'E2E PASS H1: old queued sale honoured';

  -- ---------------- M1: banked approval dies after expiry + 24h
  select * into approval from public.approve_terminal_discount(
    store_id_value, cashier_token, manager_pin, 100);
  if approval.approval_token is null then
    raise exception 'E2E FAIL M1 setup: discount approval did not mint';
  end if;
  update public.discount_approvals
  set created_at = now() - interval '2 days',
      expires_at = now() - interval '2 days' + interval '15 minutes'
  where token_hash = encode(extensions.digest(approval.approval_token, 'sha256'), 'hex');
  caught := false;
  begin
    sale_id := public.record_offline_transaction(
      jsonb_build_object(
        'localId', 'sec-banked-approval', 'storeId', store_id_value,
        'branchId', branch_id_value, 'cashShiftId', cashier_shift_id,
        'transactionNumber', 'POS-SEC-BANKED',
        'createdAt', now() - interval '2 days' + interval '5 minutes',
        'discountApprovalToken', approval.approval_token,
        'items', jsonb_build_array(jsonb_build_object(
          'productId', product_id_value, 'productName', 'Tea',
          'quantity', 1, 'unitPrice', 1000)),
        'payments', jsonb_build_array(jsonb_build_object(
          'method', 'cash', 'amount', 900)),
        'totals', jsonb_build_object(
          'subtotal', 1000, 'discount', 100, 'tax', 0,
          'roundingAdjustment', 0, 'total', 900)
      ), cashier_token);
  exception when others then
    caught := sqlerrm like '%Only a manager can approve%';
  end;
  if not caught then
    raise exception 'E2E FAIL M1: banked approval was accepted';
  end if;
  raise notice 'E2E PASS M1: banked approval rejected';

  -- ---------------- H2: quick-add wrong PIN returns null + lockout
  for i in 1..5 loop
    quick_result := public.create_terminal_quick_product(
      store_id_value, cashier_token, '0000',
      jsonb_build_object('id', quick_product_id, 'name', 'Quick Sec',
        'barcode', 'SEC-QUICK-1', 'price', 500, 'stock', 1));
    if quick_result is not null then
      raise exception 'E2E FAIL H2: wrong manager PIN created a product';
    end if;
  end loop;
  select failed_pin_attempts, pin_locked_until
  into attempts, locked_until
  from public.cashier_terminal_devices where id = device_id_value;
  if attempts < 5 or locked_until is null or locked_until <= now() then
    raise exception 'E2E FAIL H2: lockout did not engage (attempts=%, locked_until=%)',
      attempts, locked_until;
  end if;
  raise notice 'E2E PASS H2: quick-add wrong PINs lock the terminal';

  -- Correct PIN is also refused while locked (raise is fine here:
  -- no increment is owed once the lock is already engaged).
  caught := false;
  begin
    quick_result := public.create_terminal_quick_product(
      store_id_value, cashier_token, manager_pin,
      jsonb_build_object('id', quick_product_id, 'name', 'Quick Sec',
        'barcode', 'SEC-QUICK-1', 'price', 500, 'stock', 1));
  exception when others then
    caught := sqlerrm like '%temporarily locked%';
  end;
  if not caught then
    raise exception 'E2E FAIL H2: correct PIN bypassed the lockout';
  end if;
  update public.cashier_terminal_devices
  set failed_pin_attempts = 0, pin_locked_until = null
  where id = device_id_value;

  -- ---------------- L1: wallet account change is audit-logged
  insert into public.store_payment_accounts (
    store_id, branch_id, method, label, account_reference, qr_payload, is_default
  ) values (
    store_id_value, branch_id_value, 'kbzpay', 'Shop KBZPay', '09-000', 'QR-PAYLOAD-SEC', true
  );
  if not exists (
    select 1 from public.pos_audit_log
    where store_id = store_id_value and action = 'payment_account_created'
  ) then
    raise exception 'E2E FAIL L1: payment account creation not audit-logged';
  end if;
  raise notice 'E2E PASS L1: payment account change audit-logged';

  -- ---------------- M3: lock revokes the session server-side
  if not public.lock_terminal_session(store_id_value, cashier_token) then
    raise exception 'E2E FAIL M3: lock_terminal_session did not revoke';
  end if;
  if public.lock_terminal_session(store_id_value, cashier_token) then
    raise exception 'E2E FAIL M3: second lock should be a no-op';
  end if;
  caught := false;
  begin
    sale_id := public.record_offline_transaction(
      jsonb_build_object(
        'localId', 'sec-after-lock', 'storeId', store_id_value,
        'branchId', branch_id_value, 'cashShiftId', cashier_shift_id,
        'transactionNumber', 'POS-SEC-LOCKED', 'createdAt', now(),
        'items', jsonb_build_array(jsonb_build_object(
          'productId', product_id_value, 'productName', 'Tea',
          'quantity', 1, 'unitPrice', 1000)),
        'payments', jsonb_build_array(jsonb_build_object(
          'method', 'cash', 'amount', 1000)),
        'totals', jsonb_build_object(
          'subtotal', 1000, 'discount', 0, 'tax', 0,
          'roundingAdjustment', 0, 'total', 1000)
      ), cashier_token);
  exception when others then
    caught := true;
  end;
  if not caught then
    raise exception 'E2E FAIL M3: sale succeeded with a locked/revoked session';
  end if;
  raise notice 'E2E PASS M3: locked session cannot sell';
end $$;
