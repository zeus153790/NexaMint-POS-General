-- Executed Batch C test (2026-12-23 audit essential product/security).
-- Ephemeral replay database only (bootstrap stubs + all migrations).
-- NEVER run on a real Supabase project: seeds a fake shop, moves fake money.
--
-- Executes through the public RPCs: cashier manual item blocked without
-- manager approval, approved manual sale + token single-use, discount
-- token cannot cover a manual item, manager manual sale direct,
-- unknown-barcode quick-add (cashier + manager PIN), owner shift
-- open/sell/close/late-sync, and anon EXECUTE privilege checks.

do $$
declare
  owner_id constant uuid := 'a1111111-1111-1111-1111-111111111111';
  store_id_value constant uuid := 'a2222222-2222-2222-2222-222222222222';
  branch_id_value constant uuid := 'a3333333-3333-3333-3333-333333333333';
  manager_id constant uuid := 'a4444444-4444-4444-4444-444444444444';
  cashier_id constant uuid := 'a5555555-5555-5555-5555-555555555555';
  device_id_value constant uuid := 'a6666666-6666-6666-6666-666666666666';
  manager_device_id constant uuid := 'accccccc-cccc-cccc-cccc-cccccccccccc';
  cashier_shift_id constant uuid := 'a7777777-7777-7777-7777-777777777777';
  manager_shift_id constant uuid := 'a8888888-8888-8888-8888-888888888888';
  product_id_value constant uuid := 'a9999999-9999-9999-9999-999999999999';
  quick_product_id constant uuid := 'abbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  cashier_token constant text := 'batch-c-cashier-token';
  manager_token constant text := 'batch-c-manager-token';
  manager_pin constant text := '9173';
  approval record;
  sale_id uuid;
  replay_id uuid;
  owner_shift record;
  close_result record;
  caught boolean;
  fn text;
begin
  -- ------------------------------------------------------------- seed
  insert into auth.users (id, email) values (owner_id, 'owner-c@test.local');
  insert into public.stores (id, owner_user_id, name, tax_rate)
    values (store_id_value, owner_id, 'Batch C Test Shop', 0);
  update public.branches set id = branch_id_value, name = 'Main'
    where store_id = store_id_value;
  insert into public.platform_clients (
    store_id, business_name, owner_email, modules, is_active, cashier_pin_hash
  ) values (
    store_id_value, 'Batch C Test Shop', 'owner-c@test.local',
    array['manual_sales', 'open_orders', 'customers', 'reports'],
    true, extensions.crypt('7391', extensions.gen_salt('bf'))
  );
  insert into public.store_modules (store_id, module_key, is_enabled)
  select store_id_value, module_key, true
  from unnest(array['manual_sales','open_orders','customers','reports']) as module_key
  on conflict (store_id, module_key) do update set is_enabled = true;
  insert into public.store_members (id, store_id, name, role, pin_code_hash)
    values (manager_id, store_id_value, 'Manager C', 'manager',
      extensions.crypt(manager_pin, extensions.gen_salt('bf')));
  insert into public.store_members (id, store_id, name, role, pin_code_hash)
    values (cashier_id, store_id_value, 'Cashier C', 'cashier',
      extensions.crypt('4815', extensions.gen_salt('bf')));
  insert into public.store_member_branches (store_id, branch_id, member_id)
    values (store_id_value, branch_id_value, manager_id),
           (store_id_value, branch_id_value, cashier_id);
  insert into public.cashier_terminal_devices (id, store_id, branch_id, label, token_hash)
    values (device_id_value, store_id_value, branch_id_value, 'Till C',
      encode(extensions.digest('device-c', 'sha256'), 'hex')),
      (manager_device_id, store_id_value, branch_id_value, 'Manager Till C',
      encode(extensions.digest('device-c-manager', 'sha256'), 'hex'));
  insert into public.cashier_terminal_sessions (
    store_id, branch_id, device_id, member_id, token_hash, expires_at
  ) values
    (store_id_value, branch_id_value, device_id_value, cashier_id,
      encode(extensions.digest(cashier_token, 'sha256'), 'hex'),
      now() + interval '12 hours'),
    (store_id_value, branch_id_value, manager_device_id, manager_id,
      encode(extensions.digest(manager_token, 'sha256'), 'hex'),
      now() + interval '12 hours');
  insert into public.cash_shifts (
    id, store_id, branch_id, device_id, member_id, opening_float, status
  ) values
    (cashier_shift_id, store_id_value, branch_id_value, device_id_value,
      cashier_id, 0, 'open'),
    (manager_shift_id, store_id_value, branch_id_value, manager_device_id,
      manager_id, 0, 'open');
  insert into public.products (id, store_id, name, sku, price, cost, stock)
    values (product_id_value, store_id_value, 'Tea', 'TEA1', 1000, 600, 50);
  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
    values (branch_id_value, store_id_value, product_id_value, 50)
    on conflict (branch_id, product_id) do update set quantity = 50;

  -- ---------------- manual item by cashier WITHOUT approval: blocked
  caught := false;
  begin
    sale_id := public.record_offline_transaction(
      jsonb_build_object(
        'localId', 'c-manual-no-approval', 'storeId', store_id_value,
        'branchId', branch_id_value, 'cashShiftId', cashier_shift_id,
        'transactionNumber', 'POS-C-MANUAL-0', 'createdAt', now(),
        'items', jsonb_build_array(jsonb_build_object(
          'productId', 'manual', 'productName', 'Loose item',
          'quantity', 1, 'unitPrice', 3000)),
        'payments', jsonb_build_array(jsonb_build_object(
          'method', 'cash', 'amount', 3000)),
        'totals', jsonb_build_object(
          'subtotal', 3000, 'discount', 0, 'tax', 0,
          'roundingAdjustment', 0, 'total', 3000)
      ), cashier_token);
  exception when others then
    caught := sqlerrm like '%Manual item needs manager approval%';
  end;
  if not caught then
    raise exception 'E2E FAIL: cashier manual item without approval was not blocked';
  end if;
  raise notice 'E2E PASS: cashier manual item blocked without manager approval';

  -- Wrong manager PIN mints nothing.
  select * into approval from public.approve_terminal_manual_item(
    store_id_value, cashier_token, '0000', 3000);
  if approval.approval_token is not null then
    raise exception 'E2E FAIL: wrong manager PIN minted a manual approval';
  end if;

  -- Correct PIN: approved manual sale succeeds and is audit-logged.
  select * into approval from public.approve_terminal_manual_item(
    store_id_value, cashier_token, manager_pin, 3000);
  if approval.approval_token is null then
    raise exception 'E2E FAIL: manager PIN did not mint a manual approval';
  end if;
  sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'c-manual-approved', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', cashier_shift_id,
      'transactionNumber', 'POS-C-MANUAL-1', 'createdAt', now(),
      'manualApprovalToken', approval.approval_token,
      'items', jsonb_build_array(jsonb_build_object(
        'productId', 'manual', 'productName', 'Loose item',
        'quantity', 1, 'unitPrice', 3000)),
      'payments', jsonb_build_array(jsonb_build_object(
        'method', 'cash', 'amount', 3000)),
      'totals', jsonb_build_object(
        'subtotal', 3000, 'discount', 0, 'tax', 0,
        'roundingAdjustment', 0, 'total', 3000)
    ), cashier_token);
  if sale_id is null or not exists (
    select 1 from public.transactions
    where id = sale_id
      and metadata ->> 'manualApprovedByName' = 'Manager C'
      and (metadata ->> 'manualTotal')::numeric = 3000
  ) then
    raise exception 'E2E FAIL: approved manual sale metadata missing';
  end if;
  if not exists (
    select 1 from public.pos_audit_log
    where store_id = store_id_value and action = 'manual_item_sale'
  ) then
    raise exception 'E2E FAIL: manual sale was not audit-logged';
  end if;
  raise notice 'E2E PASS: manager-approved manual sale executed + audit-logged';

  -- Replay returns the same sale; token reuse on a new sale is blocked.
  replay_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'c-manual-approved', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', cashier_shift_id,
      'transactionNumber', 'POS-C-MANUAL-1', 'createdAt', now(),
      'manualApprovalToken', approval.approval_token,
      'items', jsonb_build_array(jsonb_build_object(
        'productId', 'manual', 'productName', 'Loose item',
        'quantity', 1, 'unitPrice', 3000)),
      'payments', jsonb_build_array(jsonb_build_object(
        'method', 'cash', 'amount', 3000)),
      'totals', jsonb_build_object(
        'subtotal', 3000, 'discount', 0, 'tax', 0,
        'roundingAdjustment', 0, 'total', 3000)
    ), cashier_token);
  if replay_id <> sale_id then
    raise exception 'E2E FAIL: manual sale replay created a duplicate';
  end if;
  caught := false;
  begin
    sale_id := public.record_offline_transaction(
      jsonb_build_object(
        'localId', 'c-manual-token-reuse', 'storeId', store_id_value,
        'branchId', branch_id_value, 'cashShiftId', cashier_shift_id,
        'transactionNumber', 'POS-C-MANUAL-2', 'createdAt', now(),
        'manualApprovalToken', approval.approval_token,
        'items', jsonb_build_array(jsonb_build_object(
          'productId', 'manual', 'productName', 'Loose item',
          'quantity', 1, 'unitPrice', 3000)),
        'payments', jsonb_build_array(jsonb_build_object(
          'method', 'cash', 'amount', 3000)),
        'totals', jsonb_build_object(
          'subtotal', 3000, 'discount', 0, 'tax', 0,
          'roundingAdjustment', 0, 'total', 3000)
      ), cashier_token);
  exception when others then
    caught := sqlerrm like '%Manual item needs manager approval%';
  end;
  if not caught then
    raise exception 'E2E FAIL: manual approval token was reusable';
  end if;
  raise notice 'E2E PASS: manual approval is single-use, replay idempotent';

  -- A discount approval token must not cover a manual item.
  select * into approval from public.approve_terminal_discount(
    store_id_value, cashier_token, manager_pin, 5000);
  caught := false;
  begin
    sale_id := public.record_offline_transaction(
      jsonb_build_object(
        'localId', 'c-manual-discount-token', 'storeId', store_id_value,
        'branchId', branch_id_value, 'cashShiftId', cashier_shift_id,
        'transactionNumber', 'POS-C-MANUAL-3', 'createdAt', now(),
        'manualApprovalToken', approval.approval_token,
        'items', jsonb_build_array(jsonb_build_object(
          'productId', 'manual', 'productName', 'Loose item',
          'quantity', 1, 'unitPrice', 3000)),
        'payments', jsonb_build_array(jsonb_build_object(
          'method', 'cash', 'amount', 3000)),
        'totals', jsonb_build_object(
          'subtotal', 3000, 'discount', 0, 'tax', 0,
          'roundingAdjustment', 0, 'total', 3000)
      ), cashier_token);
  exception when others then
    caught := sqlerrm like '%Manual item needs manager approval%';
  end;
  if not caught then
    raise exception 'E2E FAIL: discount token covered a manual item';
  end if;
  raise notice 'E2E PASS: approval purposes are not interchangeable';

  -- Manager terminal rings a manual item directly.
  sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'c-manual-manager', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', manager_shift_id,
      'transactionNumber', 'POS-C-MANUAL-4', 'createdAt', now(),
      'items', jsonb_build_array(jsonb_build_object(
        'productId', 'manual', 'productName', 'Manager loose item',
        'quantity', 2, 'unitPrice', 1500)),
      'payments', jsonb_build_array(jsonb_build_object(
        'method', 'cash', 'amount', 3000)),
      'totals', jsonb_build_object(
        'subtotal', 3000, 'discount', 0, 'tax', 0,
        'roundingAdjustment', 0, 'total', 3000)
    ), manager_token);
  if sale_id is null then
    raise exception 'E2E FAIL: manager manual sale returned no id';
  end if;
  raise notice 'E2E PASS: manager manual sale direct';

  -- ---------------- unknown barcode quick-add
  caught := false;
  begin
    perform public.create_terminal_quick_product(
      store_id_value, cashier_token, '',
      jsonb_build_object('id', quick_product_id, 'name', 'New Soap',
        'barcode', '8850001', 'price', 2500, 'stock', 10));
  exception when others then
    caught := sqlerrm like '%Manager PIN was not accepted%';
  end;
  if not caught then
    raise exception 'E2E FAIL: cashier quick-add without manager PIN succeeded';
  end if;
  sale_id := public.create_terminal_quick_product(
    store_id_value, cashier_token, manager_pin,
    jsonb_build_object('id', quick_product_id, 'name', 'New Soap',
      'barcode', '8850001', 'price', 2500, 'stock', 10));
  if sale_id <> quick_product_id or not exists (
    select 1 from public.branch_inventory
    where branch_id = branch_id_value and product_id = quick_product_id
      and quantity = 10
  ) then
    raise exception 'E2E FAIL: quick-add product/branch stock missing';
  end if;
  caught := false;
  begin
    perform public.create_terminal_quick_product(
      store_id_value, manager_token, '',
      jsonb_build_object('id', gen_random_uuid(), 'name', 'Copy Soap',
        'barcode', '8850001', 'price', 2600, 'stock', 5));
  exception when others then
    caught := sqlerrm like '%already belongs to another item%';
  end;
  if not caught then
    raise exception 'E2E FAIL: duplicate barcode quick-add succeeded';
  end if;
  -- The quick-added product sells immediately on the cashier terminal.
  sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'c-quick-sale', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', cashier_shift_id,
      'transactionNumber', 'POS-C-QUICK-1', 'createdAt', now(),
      'items', jsonb_build_array(jsonb_build_object(
        'productId', quick_product_id, 'quantity', 1, 'unitPrice', 2500)),
      'payments', jsonb_build_array(jsonb_build_object(
        'method', 'cash', 'amount', 2500)),
      'totals', jsonb_build_object(
        'subtotal', 2500, 'discount', 0, 'tax', 0,
        'roundingAdjustment', 0, 'total', 2500)
    ), cashier_token);
  if sale_id is null then
    raise exception 'E2E FAIL: quick-added product sale returned no id';
  end if;
  raise notice 'E2E PASS: quick-add gated, created, duplicate blocked, sells';

  -- ---------------- owner selling with an owner shift
  perform set_config('request.jwt.claim.sub', owner_id::text, true);
  select * into owner_shift from public.open_owner_cash_shift(
    store_id_value, branch_id_value, 10000, null);
  if owner_shift.id is null then
    raise exception 'E2E FAIL: owner shift did not open';
  end if;
  -- Opening again is idempotent.
  select * into close_result from public.open_owner_cash_shift(
    store_id_value, branch_id_value, 99999, null);
  if close_result.id <> owner_shift.id then
    raise exception 'E2E FAIL: second owner shift open created a duplicate';
  end if;

  sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'c-owner-sale', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', owner_shift.id,
      'transactionNumber', 'POS-C-OWNER-1', 'createdAt', now(),
      'items', jsonb_build_array(
        jsonb_build_object('productId', product_id_value,
          'quantity', 2, 'unitPrice', 1000),
        jsonb_build_object('productId', 'manual',
          'productName', 'Owner loose item', 'quantity', 1, 'unitPrice', 500)),
      'payments', jsonb_build_array(jsonb_build_object(
        'method', 'cash', 'amount', 2500)),
      'totals', jsonb_build_object(
        'subtotal', 2500, 'discount', 0, 'tax', 0,
        'roundingAdjustment', 0, 'total', 2500)
    ), null);
  if sale_id is null or not exists (
    select 1 from public.transactions
    where id = sale_id
      and cash_shift_id = owner_shift.id
      and metadata ->> 'ownerSale' = 'true'
      and metadata ->> 'cashierName' = 'Shop owner'
  ) then
    raise exception 'E2E FAIL: owner sale attribution missing';
  end if;
  raise notice 'E2E PASS: owner sale on owner shift (catalog + manual direct)';

  -- Owner sale cannot borrow a cashier shift.
  caught := false;
  begin
    sale_id := public.record_offline_transaction(
      jsonb_build_object(
        'localId', 'c-owner-borrow-shift', 'storeId', store_id_value,
        'branchId', branch_id_value, 'cashShiftId', cashier_shift_id,
        'transactionNumber', 'POS-C-OWNER-2', 'createdAt', now(),
        'items', jsonb_build_array(jsonb_build_object(
          'productId', product_id_value, 'quantity', 1, 'unitPrice', 1000)),
        'payments', jsonb_build_array(jsonb_build_object(
          'method', 'cash', 'amount', 1000)),
        'totals', jsonb_build_object(
          'subtotal', 1000, 'discount', 0, 'tax', 0,
          'roundingAdjustment', 0, 'total', 1000)
      ), null);
  exception when others then
    caught := sqlerrm like '%Cash shift%';
  end;
  if not caught then
    raise exception 'E2E FAIL: owner sale borrowed a cashier shift';
  end if;

  -- Close with exact count: float 10000 + cash 2500 = 12500, variance 0.
  select * into close_result from public.close_owner_cash_shift(
    store_id_value, owner_shift.id, 12500, null);
  if close_result.expected_cash <> 12500 or close_result.variance <> 0 then
    raise exception 'E2E FAIL: owner shift close expected % variance %, want 12500/0',
      close_result.expected_cash, close_result.variance;
  end if;
  -- Late-sync owner sale on the closed shift records flagged, not lost.
  sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'c-owner-late-sale', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', owner_shift.id,
      'transactionNumber', 'POS-C-OWNER-3', 'createdAt', now(),
      'items', jsonb_build_array(jsonb_build_object(
        'productId', product_id_value, 'quantity', 1, 'unitPrice', 1000)),
      'payments', jsonb_build_array(jsonb_build_object(
        'method', 'cash', 'amount', 1000)),
      'totals', jsonb_build_object(
        'subtotal', 1000, 'discount', 0, 'tax', 0,
        'roundingAdjustment', 0, 'total', 1000)
    ), null);
  if sale_id is null or not exists (
    select 1 from public.transactions
    where id = sale_id and late_shift_sync = true
  ) then
    raise exception 'E2E FAIL: late owner sale not flagged';
  end if;
  perform set_config('request.jwt.claim.sub', '', true);
  raise notice 'E2E PASS: owner shift close exact + late-sync flagged';

  -- ---------------- anon EXECUTE sweep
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
    'public.get_active_owner_cash_shift(uuid, uuid)',
    'public.open_owner_cash_shift(uuid, uuid, numeric, text)',
    'public.close_owner_cash_shift(uuid, uuid, numeric, text)'
  ] loop
    if has_function_privilege('anon', fn, 'execute') then
      raise exception 'E2E FAIL: anon can still execute %', fn;
    end if;
    if not has_function_privilege('authenticated', fn, 'execute') then
      raise exception 'E2E FAIL: authenticated lost execute on %', fn;
    end if;
  end loop;
  -- Terminal-token RPCs stay reachable by anon (token is the credential).
  if not has_function_privilege('anon',
      'public.approve_terminal_manual_item(uuid, text, text, numeric)', 'execute')
    or not has_function_privilege('anon',
      'public.create_terminal_quick_product(uuid, text, text, jsonb)', 'execute') then
    raise exception 'E2E FAIL: terminal RPCs must stay anon-executable with token';
  end if;
  raise notice 'E2E PASS: anon EXECUTE revoked on owner RPCs, terminal RPCs intact';
end $$;
