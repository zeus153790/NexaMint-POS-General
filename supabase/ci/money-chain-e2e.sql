-- Executed end-to-end money-chain test (Batch A, audit F1-F3).
--
-- Runs against an ephemeral replay database only (supabase/ci/bootstrap.sql
-- stubs + every migration in filename order), via
-- scripts/ci-replay-migrations.sh on plain Postgres and via the pglite
-- vitest in src/services/moneyChainSql.test.ts. NEVER run on a real
-- Supabase project: it seeds a fake shop and moves fake money.
--
-- Unlike the older supabase/tests/*_test.sql acceptance scripts, this does
-- not string-match function bodies. It EXECUTES the public RPCs exactly as
-- the terminal does -- record_offline_transaction and process_pos_return
-- through the full wrapper chain -- and asserts stock, totals, khaata
-- balance and ledger after each step, including idempotent replays.
-- String-match tests are how F1-F3 shipped broken; do not regress to them.
--
-- Shop: 5% tax, product Rice 1kg retail 5000 / cost 3000 / stock 100,
-- khaata customer with a 4500 override price and a 100000 credit limit.
-- Manager terminal session token is the literal 'test-terminal-token'.

do $$
declare
  owner_id constant uuid := '11111111-1111-1111-1111-111111111111';
  store_id_value constant uuid := '22222222-2222-2222-2222-222222222222';
  branch_id_value constant uuid := '33333333-3333-3333-3333-333333333333';
  manager_id constant uuid := '44444444-4444-4444-4444-444444444444';
  device_id_value constant uuid := '55555555-5555-5555-5555-555555555555';
  shift_id_value constant uuid := '66666666-6666-6666-6666-666666666666';
  product_id_value constant uuid := '77777777-7777-7777-7777-777777777777';
  customer_id_value constant uuid := '88888888-8888-8888-8888-888888888888';
  terminal_token constant text := 'test-terminal-token';
  cash_sale_id uuid;
  cash_sale_replay_id uuid;
  cash_item_id uuid;
  return_result jsonb;
  credit_sale_id uuid;
  credit_item_id uuid;
  split_sale_id uuid;
  override_sale_id uuid;
  balance numeric;
  stock_now numeric;
  ledger_sum numeric;
  return_txn_total numeric;
  return_payment_amount numeric;
  return_payment_method text;
begin
  -- ------------------------------------------------------------- seed
  insert into auth.users (id, email) values (owner_id, 'owner@test.local');
  insert into public.stores (id, owner_user_id, name, tax_rate)
    values (store_id_value, owner_id, 'Money Chain Test Shop', 0.05);
  -- Store creation auto-creates the default branch; adopt it under a
  -- fixed id before anything references it.
  update public.branches set id = branch_id_value, name = 'Main'
    where store_id = store_id_value;
  insert into public.platform_clients (
    store_id, business_name, owner_email, modules, is_active, cashier_pin_hash
  ) values (
    store_id_value, 'Money Chain Test Shop', 'owner@test.local',
    array['manual_sales', 'open_orders', 'customers', 'reports', 'multi_branch'],
    true, extensions.crypt('7391', extensions.gen_salt('bf'))
  );
  insert into public.store_members (id, store_id, name, role)
    values (manager_id, store_id_value, 'Manager', 'manager');
  insert into public.store_member_branches (store_id, branch_id, member_id)
    values (store_id_value, branch_id_value, manager_id);
  insert into public.cashier_terminal_devices (id, store_id, branch_id, label, token_hash)
    values (device_id_value, store_id_value, branch_id_value, 'Till 1',
      encode(extensions.digest('device-token', 'sha256'), 'hex'));
  insert into public.cashier_terminal_sessions (
    store_id, branch_id, device_id, member_id, token_hash, expires_at
  ) values (
    store_id_value, branch_id_value, device_id_value, manager_id,
    encode(extensions.digest(terminal_token, 'sha256'), 'hex'),
    now() + interval '12 hours'
  );
  insert into public.cash_shifts (
    id, store_id, branch_id, device_id, member_id, opening_float, status
  ) values (
    shift_id_value, store_id_value, branch_id_value, device_id_value,
    manager_id, 0, 'open'
  );
  insert into public.products (id, store_id, name, sku, price, cost, stock)
    values (product_id_value, store_id_value, 'Rice 1kg', 'RICE1', 5000, 3000, 100);
  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
    values (branch_id_value, store_id_value, product_id_value, 100)
    on conflict (branch_id, product_id) do update set quantity = 100;
  insert into public.customers (
    id, store_id, name, phone, credit_enabled, credit_limit, credit_balance
  ) values (
    customer_id_value, store_id_value, 'Khaata Customer', '09000000000',
    true, 100000, 0
  );
  insert into public.customer_product_prices (store_id, customer_id, product_id, price)
    values (store_id_value, customer_id_value, product_id_value, 4500);

  -- ------------------------------------------- cash sale 2 x 5000 + tax
  cash_sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'e2e-cash-sale-1',
      'storeId', store_id_value,
      'branchId', branch_id_value,
      'cashShiftId', shift_id_value,
      'transactionNumber', 'POS-E2E-CASH-1',
      'createdAt', now(),
      'items', jsonb_build_array(jsonb_build_object(
        'productId', product_id_value, 'quantity', 2, 'unitPrice', 5000)),
      'payments', jsonb_build_array(jsonb_build_object(
        'method', 'cash', 'amount', 10500)),
      'totals', jsonb_build_object(
        'subtotal', 10000, 'discount', 0, 'tax', 500,
        'roundingAdjustment', 0, 'total', 10500)
    ), terminal_token);
  if cash_sale_id is null then
    raise exception 'E2E FAIL: cash sale returned no id';
  end if;
  select stock into stock_now from public.products where id = product_id_value;
  if stock_now <> 98 then
    raise exception 'E2E FAIL: stock after cash sale is %, expected 98', stock_now;
  end if;
  raise notice 'E2E PASS: cash sale executed';

  -- Idempotent replay of the same queued sale: same id, stock once.
  cash_sale_replay_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'e2e-cash-sale-1',
      'storeId', store_id_value,
      'branchId', branch_id_value,
      'cashShiftId', shift_id_value,
      'transactionNumber', 'POS-E2E-CASH-1',
      'createdAt', now(),
      'items', jsonb_build_array(jsonb_build_object(
        'productId', product_id_value, 'quantity', 2, 'unitPrice', 5000)),
      'payments', jsonb_build_array(jsonb_build_object(
        'method', 'cash', 'amount', 10500)),
      'totals', jsonb_build_object(
        'subtotal', 10000, 'discount', 0, 'tax', 500,
        'roundingAdjustment', 0, 'total', 10500)
    ), terminal_token);
  select stock into stock_now from public.products where id = product_id_value;
  if cash_sale_replay_id <> cash_sale_id or stock_now <> 98 then
    raise exception 'E2E FAIL: cash sale replay id % / stock %, expected same id / 98',
      cash_sale_replay_id, stock_now;
  end if;
  raise notice 'E2E PASS: cash sale idempotent replay';

  -- ------------------------------------- cash return of 1 (F1: was broken)
  select id into cash_item_id from public.transaction_items
    where transaction_id = cash_sale_id;
  return_result := public.process_pos_return(
    store_id_value, cash_sale_id,
    jsonb_build_array(jsonb_build_object(
      'originalTransactionItemId', cash_item_id,
      'quantity', 1,
      'clientReturnId', '99999999-9999-9999-9999-999999999999')),
    'cash', 'damaged packaging', terminal_token);
  if (return_result ->> 'refundAmount')::numeric <> 5250 then
    raise exception 'E2E FAIL: cash return refund is %, expected 5250',
      return_result ->> 'refundAmount';
  end if;
  select total into return_txn_total from public.transactions
    where id = (return_result ->> 'id')::uuid;
  select amount, method into return_payment_amount, return_payment_method
    from public.payments
    where transaction_id = (return_result ->> 'id')::uuid;
  select stock into stock_now from public.products where id = product_id_value;
  if return_txn_total <> -5250 or return_payment_amount <> -5250
     or return_payment_method <> 'cash' or stock_now <> 99 then
    raise exception 'E2E FAIL: cash return rows total % payment %/% stock %, expected -5250/-5250/cash/99',
      return_txn_total, return_payment_amount, return_payment_method, stock_now;
  end if;
  raise notice 'E2E PASS: cash return executed (negative rows accepted)';

  -- Return replay: same clientReturnId must not restock/refund twice.
  return_result := public.process_pos_return(
    store_id_value, cash_sale_id,
    jsonb_build_array(jsonb_build_object(
      'originalTransactionItemId', cash_item_id,
      'quantity', 1,
      'clientReturnId', '99999999-9999-9999-9999-999999999999')),
    'cash', 'damaged packaging', terminal_token);
  select stock into stock_now from public.products where id = product_id_value;
  if coalesce((return_result ->> 'idempotentReplay')::boolean, false) is not true
     or stock_now <> 99 then
    raise exception 'E2E FAIL: return replay result % stock %, expected idempotentReplay/99',
      return_result, stock_now;
  end if;
  raise notice 'E2E PASS: return idempotent replay';

  -- ----------------------- khaata credit sale at override price (F2)
  credit_sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'e2e-credit-sale-1',
      'storeId', store_id_value,
      'branchId', branch_id_value,
      'cashShiftId', shift_id_value,
      'customerId', customer_id_value,
      'transactionNumber', 'POS-E2E-CREDIT-1',
      'createdAt', now(),
      'items', jsonb_build_array(jsonb_build_object(
        'productId', product_id_value, 'quantity', 2, 'unitPrice', 4500)),
      'payments', jsonb_build_array(jsonb_build_object(
        'method', 'credit', 'amount', 9450)),
      'totals', jsonb_build_object(
        'subtotal', 9000, 'discount', 0, 'tax', 450,
        'roundingAdjustment', 0, 'total', 9450)
    ), terminal_token);
  select credit_balance into balance from public.customers
    where id = customer_id_value;
  if balance <> 9450 then
    raise exception 'E2E FAIL: khaata balance after credit sale is %, expected 9450', balance;
  end if;
  if not exists (
    select 1 from public.transactions
    where id = credit_sale_id and customer_id = customer_id_value
  ) then
    raise exception 'E2E FAIL: credit sale transaction has no customer attribution';
  end if;
  if not exists (
    select 1 from public.customer_credit_ledger
    where transaction_id = credit_sale_id
      and entry_type = 'credit_sale' and amount = 9450 and balance_after = 9450
  ) then
    raise exception 'E2E FAIL: credit_sale ledger entry missing/wrong';
  end if;
  raise notice 'E2E PASS: khaata credit sale executed, balance 9450';

  -- Credit sale replay must not double-post the khaata.
  perform public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'e2e-credit-sale-1',
      'storeId', store_id_value,
      'branchId', branch_id_value,
      'cashShiftId', shift_id_value,
      'customerId', customer_id_value,
      'transactionNumber', 'POS-E2E-CREDIT-1',
      'createdAt', now(),
      'items', jsonb_build_array(jsonb_build_object(
        'productId', product_id_value, 'quantity', 2, 'unitPrice', 4500)),
      'payments', jsonb_build_array(jsonb_build_object(
        'method', 'credit', 'amount', 9450)),
      'totals', jsonb_build_object(
        'subtotal', 9000, 'discount', 0, 'tax', 450,
        'roundingAdjustment', 0, 'total', 9450)
    ), terminal_token);
  select credit_balance into balance from public.customers
    where id = customer_id_value;
  if balance <> 9450 then
    raise exception 'E2E FAIL: khaata balance after credit replay is %, expected 9450', balance;
  end if;
  raise notice 'E2E PASS: credit sale idempotent replay';

  -- --------------------------- split cash + credit at override price
  split_sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'e2e-split-sale-1',
      'storeId', store_id_value,
      'branchId', branch_id_value,
      'cashShiftId', shift_id_value,
      'customerId', customer_id_value,
      'transactionNumber', 'POS-E2E-SPLIT-1',
      'createdAt', now(),
      'items', jsonb_build_array(jsonb_build_object(
        'productId', product_id_value, 'quantity', 2, 'unitPrice', 4500)),
      'payments', jsonb_build_array(
        jsonb_build_object('method', 'cash', 'amount', 4725),
        jsonb_build_object('method', 'credit', 'amount', 4725)),
      'totals', jsonb_build_object(
        'subtotal', 9000, 'discount', 0, 'tax', 450,
        'roundingAdjustment', 0, 'total', 9450)
    ), terminal_token);
  select credit_balance into balance from public.customers
    where id = customer_id_value;
  if split_sale_id is null or balance <> 14175 then
    raise exception 'E2E FAIL: khaata balance after split sale is %, expected 14175', balance;
  end if;
  raise notice 'E2E PASS: split cash+credit sale executed, balance 14175';

  -- ------------- per-customer override price on a plain cash sale (F2)
  override_sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'e2e-override-sale-1',
      'storeId', store_id_value,
      'branchId', branch_id_value,
      'cashShiftId', shift_id_value,
      'customerId', customer_id_value,
      'transactionNumber', 'POS-E2E-OVERRIDE-1',
      'createdAt', now(),
      'items', jsonb_build_array(jsonb_build_object(
        'productId', product_id_value, 'quantity', 1, 'unitPrice', 4500)),
      'payments', jsonb_build_array(jsonb_build_object(
        'method', 'cash', 'amount', 4725)),
      'totals', jsonb_build_object(
        'subtotal', 4500, 'discount', 0, 'tax', 225,
        'roundingAdjustment', 0, 'total', 4725)
    ), terminal_token);
  if override_sale_id is null then
    raise exception 'E2E FAIL: customer override cash sale returned no id';
  end if;
  raise notice 'E2E PASS: customer override price sale executed';

  -- --------------------------------- return to khaata (F3: was broken)
  select id into credit_item_id from public.transaction_items
    where transaction_id = credit_sale_id;
  return_result := public.process_pos_return(
    store_id_value, credit_sale_id,
    jsonb_build_array(jsonb_build_object(
      'originalTransactionItemId', credit_item_id,
      'quantity', 1,
      'clientReturnId', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')),
    'credit', 'wrong size', terminal_token);
  if (return_result ->> 'refundAmount')::numeric <> 4725
     or return_result ->> 'refundMethod' <> 'credit' then
    raise exception 'E2E FAIL: return-to-khaata result %, expected refund 4725 method credit',
      return_result;
  end if;
  select credit_balance into balance from public.customers
    where id = customer_id_value;
  if balance <> 9450 then
    raise exception 'E2E FAIL: khaata balance after return-to-khaata is %, expected 9450 (14175 - 4725)',
      balance;
  end if;
  if not exists (
    select 1 from public.customer_credit_ledger
    where transaction_id = (return_result ->> 'id')::uuid
      and entry_type = 'return_credit' and amount = -4725 and balance_after = 9450
  ) then
    raise exception 'E2E FAIL: return_credit ledger entry missing/wrong';
  end if;
  select amount, method into return_payment_amount, return_payment_method
    from public.payments
    where transaction_id = (return_result ->> 'id')::uuid;
  if return_payment_amount <> -4725 or return_payment_method <> 'credit' then
    raise exception 'E2E FAIL: return-to-khaata payment %/%, expected -4725/credit',
      return_payment_amount, return_payment_method;
  end if;
  if not exists (
    select 1 from public.transaction_returns
    where return_transaction_id = (return_result ->> 'id')::uuid
      and refund_method = 'credit'
  ) then
    raise exception 'E2E FAIL: transaction_returns refund_method is not credit';
  end if;
  raise notice 'E2E PASS: return to khaata executed, balance reduced to 9450';

  -- Return-to-khaata replay must not reduce the balance twice.
  return_result := public.process_pos_return(
    store_id_value, credit_sale_id,
    jsonb_build_array(jsonb_build_object(
      'originalTransactionItemId', credit_item_id,
      'quantity', 1,
      'clientReturnId', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')),
    'credit', 'wrong size', terminal_token);
  select credit_balance into balance from public.customers
    where id = customer_id_value;
  if coalesce((return_result ->> 'idempotentReplay')::boolean, false) is not true
     or balance <> 9450 then
    raise exception 'E2E FAIL: return-to-khaata replay balance %, expected 9450', balance;
  end if;
  raise notice 'E2E PASS: return-to-khaata idempotent replay';

  -- ---------------- sign-aware guards still reject wrong-sign money
  begin
    insert into public.transactions (
      store_id, branch_id, transaction_number, status,
      subtotal, discount, tax, total, metadata
    ) values (
      store_id_value, branch_id_value, 'E2E-BAD-SALE', 'completed',
      -100, 0, 0, -100, jsonb_build_object('source', 'offline_queue')
    );
    raise exception 'E2E FAIL: negative sale transaction was accepted';
  exception when check_violation then
    null;
  end;
  begin
    insert into public.transactions (
      store_id, branch_id, transaction_number, status,
      subtotal, discount, tax, total, metadata
    ) values (
      store_id_value, branch_id_value, 'E2E-BAD-RETURN', 'completed',
      100, 0, 0, 100, jsonb_build_object('source', 'return')
    );
    raise exception 'E2E FAIL: positive return transaction was accepted';
  exception when check_violation then
    null;
  end;
  begin
    insert into public.transaction_items (
      store_id, transaction_id, product_name, unit_price, quantity, line_total
    ) values (
      store_id_value, cash_sale_id, 'Rice 1kg', 5000, -1, 5000
    );
    raise exception 'E2E FAIL: sign-mismatched transaction item was accepted';
  exception when check_violation then
    null;
  end;
  begin
    insert into public.payments (store_id, transaction_id, method, amount, metadata)
    values (store_id_value, cash_sale_id, 'cash', -100, '{}'::jsonb);
    raise exception 'E2E FAIL: negative sale payment was accepted';
  exception when check_violation then
    null;
  end;
  raise notice 'E2E PASS: sign-aware constraints reject wrong-sign money';

  -- -------------------------------------------- ledger truth = balance
  select coalesce(sum(amount), 0) into ledger_sum
    from public.customer_credit_ledger
    where customer_id = customer_id_value;
  select credit_balance into balance from public.customers
    where id = customer_id_value;
  select stock into stock_now from public.products where id = product_id_value;
  if ledger_sum <> balance then
    raise exception 'E2E FAIL: ledger sum % <> khaata balance %', ledger_sum, balance;
  end if;
  if stock_now <> 95 then
    raise exception 'E2E FAIL: final stock %, expected 95', stock_now;
  end if;
  raise notice 'E2E PASS: ledger sum equals khaata balance, final stock 95';
  raise notice 'MONEY CHAIN E2E: ALL PASSED';
end;
$$;

-- =====================================================================
-- Batch B (audit F4-F8, F10) executed scenarios. Continues the shop
-- above: rice stock 95, khaata balance 9450, tax 5%, override 4500.
-- =====================================================================
do $$
declare
  owner_id constant uuid := '11111111-1111-1111-1111-111111111111';
  store_id_value constant uuid := '22222222-2222-2222-2222-222222222222';
  branch_id_value constant uuid := '33333333-3333-3333-3333-333333333333';
  manager_id constant uuid := '44444444-4444-4444-4444-444444444444';
  shift_id_value constant uuid := '66666666-6666-6666-6666-666666666666';
  product_id_value constant uuid := '77777777-7777-7777-7777-777777777777';
  customer_id_value constant uuid := '88888888-8888-8888-8888-888888888888';
  terminal_token constant text := 'test-terminal-token';
  tea_id constant uuid := 'a1111111-1111-4111-8111-111111111111';
  milk_id constant uuid := 'a2222222-2222-4222-8222-222222222222';
  yogurt_id constant uuid := 'a3333333-3333-4333-8333-333333333333';
  cashier2_id constant uuid := 'b1111111-1111-4111-8111-111111111111';
  device2_id constant uuid := 'b2222222-2222-4222-8222-222222222222';
  shift2_id constant uuid := 'b3333333-3333-4333-8333-333333333333';
  branch2_id constant uuid := 'b4444444-4444-4444-8444-444444444444';
  sale_id uuid;
  variant_id_value uuid;
  held_order_id uuid;
  held_version integer;
  stock_now numeric;
  branch_stock_now numeric;
  variant_stock_now numeric;
  branch_variant_now numeric;
  lot_qty numeric;
  error_message text;
  report_row record;
  pl_row record;
  drift_count integer;
  fixed_count integer;
  yangon_today date := (now() at time zone 'Asia/Yangon')::date;
begin
  insert into public.store_modules (store_id, module_key, is_enabled)
  select store_id_value, module_key, true
  from unnest(array['open_orders','reports','profit_loss_reports','wholesale',
    'variants','multi_branch','manual_sales','customers']) as module_key
  on conflict (store_id, module_key) do update set is_enabled = true;

  -- ---------------- F4: price rose while queued -> honoured + flagged
  update public.products set price = 6000 where id = product_id_value;
  sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'e2e-b-price-variance', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', shift_id_value,
      'transactionNumber', 'POS-E2E-B-PRICE', 'createdAt', now() - interval '2 hours',
      'items', jsonb_build_array(jsonb_build_object(
        'productId', product_id_value, 'quantity', 1, 'unitPrice', 5000)),
      'payments', jsonb_build_array(jsonb_build_object('method', 'cash', 'amount', 5250)),
      'totals', jsonb_build_object('subtotal', 5000, 'discount', 0, 'tax', 250,
        'roundingAdjustment', 0, 'total', 5250)), terminal_token);
  if not exists (
    select 1 from public.transactions
    where id = sale_id
      and jsonb_array_length(metadata -> 'priceVariance') = 1
      and (metadata #>> '{priceVariance,0,statedPrice}')::numeric = 5000
      and (metadata #>> '{priceVariance,0,currentPrice}')::numeric = 6000
  ) then
    raise exception 'E2E FAIL: honoured price variance not flagged in metadata';
  end if;
  if not exists (
    select 1 from public.pos_audit_log
    where store_id = store_id_value and action = 'offline_price_variance'
      and entity_id = sale_id
  ) then
    raise exception 'E2E FAIL: offline_price_variance audit row missing';
  end if;
  select stock into stock_now from public.products where id = product_id_value;
  if stock_now <> 94 then
    raise exception 'E2E FAIL: stock after price-variance sale %, expected 94', stock_now;
  end if;
  raise notice 'E2E PASS: F4 queued price honoured within policy + flagged';

  -- Outside the band: manager-review error, no silent change.
  begin
    perform public.record_offline_transaction(
      jsonb_build_object(
        'localId', 'e2e-b-price-too-far', 'storeId', store_id_value,
        'branchId', branch_id_value, 'cashShiftId', shift_id_value,
        'transactionNumber', 'POS-E2E-B-FAR', 'createdAt', now() - interval '2 hours',
        'items', jsonb_build_array(jsonb_build_object(
          'productId', product_id_value, 'quantity', 1, 'unitPrice', 1000)),
        'payments', jsonb_build_array(jsonb_build_object('method', 'cash', 'amount', 1050)),
        'totals', jsonb_build_object('subtotal', 1000, 'discount', 0, 'tax', 50,
          'roundingAdjustment', 0, 'total', 1050)), terminal_token);
    raise exception 'E2E FAIL: out-of-band queued price was accepted';
  exception when others then
    error_message := sqlerrm;
    if error_message not like '%manager review required%' then
      raise exception 'E2E FAIL: out-of-band price error is %, expected manager review', error_message;
    end if;
  end;
  update public.products set price = 5000 where id = product_id_value;
  raise notice 'E2E PASS: F4 out-of-band queued price needs manager review';

  -- ---------------- F4: tax rate changed while queued
  update public.stores set tax_rate = 0.10 where id = store_id_value;
  sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'e2e-b-tax-variance', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', shift_id_value,
      'transactionNumber', 'POS-E2E-B-TAX', 'createdAt', now() - interval '3 hours',
      'items', jsonb_build_array(jsonb_build_object(
        'productId', product_id_value, 'quantity', 1, 'unitPrice', 5000)),
      'payments', jsonb_build_array(jsonb_build_object('method', 'cash', 'amount', 5250)),
      'totals', jsonb_build_object('subtotal', 5000, 'discount', 0, 'tax', 250,
        'roundingAdjustment', 0, 'total', 5250)), terminal_token);
  if not exists (
    select 1 from public.transactions
    where id = sale_id and metadata -> 'taxVariance' is not null
      and (metadata #>> '{taxVariance,statedTax}')::numeric = 250
  ) then
    raise exception 'E2E FAIL: honoured tax variance not flagged';
  end if;
  update public.stores set tax_rate = 0.05 where id = store_id_value;
  raise notice 'E2E PASS: F4 queued tax honoured + flagged';

  -- ---------------- F4: product retired while queued
  insert into public.products (id, store_id, name, sku, price, cost, stock, is_active)
    values (tea_id, store_id_value, 'Tea', 'TEA1', 1000, 600, 10, false);
  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
    values (branch_id_value, store_id_value, tea_id, 10)
    on conflict (branch_id, product_id) do update set quantity = 10;
  sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'e2e-b-retired', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', shift_id_value,
      'transactionNumber', 'POS-E2E-B-RET', 'createdAt', now() - interval '1 hour',
      'items', jsonb_build_array(jsonb_build_object(
        'productId', tea_id, 'quantity', 1, 'unitPrice', 1000)),
      'payments', jsonb_build_array(jsonb_build_object('method', 'cash', 'amount', 1050)),
      'totals', jsonb_build_object('subtotal', 1000, 'discount', 0, 'tax', 50,
        'roundingAdjustment', 0, 'total', 1050)), terminal_token);
  select stock into stock_now from public.products where id = tea_id;
  if stock_now <> 9 or not exists (
    select 1 from public.transactions
    where id = sale_id
      and metadata #>> '{priceVariance,0,reason}' = 'retired_while_queued'
  ) then
    raise exception 'E2E FAIL: retired queued sale stock % / flag missing', stock_now;
  end if;
  raise notice 'E2E PASS: F4 retired-while-queued sale recorded + flagged';

  -- ---------------- F7: variant opening stock moves product partition
  perform set_config('request.jwt.claim.sub', owner_id::text, true);
  update public.products
    set wholesale_price = 4200, pack_size = 10, pack_price = 45000, pack_label = 'Bag'
    where id = product_id_value;
  select stock into stock_now from public.products where id = product_id_value;
  variant_id_value := public.save_product_variant(
    store_id_value, product_id_value, null, branch_id_value,
    'Large', 'RICE-L', null, 6500, 5500, 5, true);
  perform set_config('request.jwt.claim.sub', '', true);
  select stock into branch_stock_now from public.products where id = product_id_value;
  select quantity into lot_qty from public.branch_inventory
    where branch_id = branch_id_value and product_id = product_id_value;
  select stock into variant_stock_now from public.product_variants where id = variant_id_value;
  select quantity into branch_variant_now from public.branch_variant_inventory
    where branch_id = branch_id_value and variant_id = variant_id_value;
  if branch_stock_now <> stock_now + 5 or lot_qty <> branch_stock_now
    or variant_stock_now <> 5 or branch_variant_now <> 5 then
    raise exception 'E2E FAIL: variant opening partition product % branch % variant %/%',
      branch_stock_now, lot_qty, variant_stock_now, branch_variant_now;
  end if;
  raise notice 'E2E PASS: F7 variant opening stock moves product + branch';

  -- ---------------- F5: held wholesale/pack/variant/customer prices
  select saved.id, saved.version into held_order_id, held_version
  from public.save_open_order(store_id_value, null, null,
    jsonb_build_object(
      'localId', 'e2e-b-held-1', 'branchId', branch_id_value,
      'customerName', 'Held Customer', 'status', 'held',
      'priceTier', 'wholesale',
      'items', jsonb_build_array(
        jsonb_build_object('lineId', 'pack1', 'productId', product_id_value,
          'quantity', 1, 'unitPrice', 45000, 'unitType', 'pack', 'packSize', 10),
        jsonb_build_object('lineId', 'var1', 'productId', product_id_value,
          'variantId', variant_id_value, 'quantity', 2, 'unitPrice', 5500)),
      'subtotal', 56000, 'discount', 0, 'tax', 2800, 'total', 58800),
    terminal_token) saved;
  if held_order_id is null or not exists (
    select 1 from public.open_orders
    where id = held_order_id and price_tier = 'wholesale'
      and items @> '[{"lineId":"pack1","unitType":"pack","packSize":10}]'::jsonb
  ) then
    raise exception 'E2E FAIL: held trade order not persisted with tier/customer/pack';
  end if;
  -- Customer-override held order (override wins, as in Sell).
  select saved.id into sale_id
  from public.save_open_order(store_id_value, null, null,
    jsonb_build_object(
      'localId', 'e2e-b-held-override', 'branchId', branch_id_value,
      'status', 'held', 'priceTier', 'retail', 'customerId', customer_id_value,
      'items', jsonb_build_array(
        jsonb_build_object('lineId', 'ovr1', 'productId', product_id_value,
          'quantity', 1, 'unitPrice', 4500)),
      'subtotal', 4500, 'discount', 0, 'tax', 225, 'total', 4725),
    terminal_token) saved;
  if sale_id is null or not exists (
    select 1 from public.open_orders
    where id = sale_id and customer_id = customer_id_value
  ) then
    raise exception 'E2E FAIL: held customer-override order not persisted';
  end if;
  raise notice 'E2E PASS: F5 held order accepts wholesale/pack/variant/customer prices';

  -- ---------------- F10: claim blocks second terminal before payment
  insert into public.store_members (id, store_id, name, role)
    values (cashier2_id, store_id_value, 'Cashier Two', 'cashier');
  insert into public.store_member_branches (store_id, branch_id, member_id)
    values (store_id_value, branch_id_value, cashier2_id);
  insert into public.cashier_terminal_devices (id, store_id, branch_id, label, token_hash)
    values (device2_id, store_id_value, branch_id_value, 'Till 2',
      encode(extensions.digest('device-token-2', 'sha256'), 'hex'));
  insert into public.cashier_terminal_sessions (
    store_id, branch_id, device_id, member_id, token_hash, expires_at
  ) values (
    store_id_value, branch_id_value, device2_id, cashier2_id,
    encode(extensions.digest('test-terminal-token-2', 'sha256'), 'hex'),
    now() + interval '12 hours');
  insert into public.cash_shifts (
    id, store_id, branch_id, device_id, member_id, opening_float, status
  ) values (shift2_id, store_id_value, branch_id_value, device2_id, cashier2_id, 0, 'open');

  perform public.claim_open_order(store_id_value, held_order_id, terminal_token);
  begin
    perform public.claim_open_order(store_id_value, held_order_id, 'test-terminal-token-2');
    raise exception 'E2E FAIL: second terminal claimed a claimed held order';
  exception when others then
    if sqlerrm not like '%in use on another terminal%' then
      raise exception 'E2E FAIL: claim conflict error is %', sqlerrm;
    end if;
  end;
  raise notice 'E2E PASS: F10 claim blocks second terminal with clear message';

  -- Checkout by the claiming terminal.
  sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'e2e-b-held-checkout', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', shift_id_value,
      'openOrderId', held_order_id,
      'priceTier', 'wholesale',
      'transactionNumber', 'POS-E2E-B-HELD', 'createdAt', now(),
      'items', jsonb_build_array(
        jsonb_build_object('lineId', 'pack1', 'productId', product_id_value,
          'quantity', 1, 'unitPrice', 45000, 'unitType', 'pack', 'packSize', 10),
        jsonb_build_object('lineId', 'var1', 'productId', product_id_value,
          'variantId', variant_id_value, 'quantity', 2, 'unitPrice', 5500)),
      'payments', jsonb_build_array(jsonb_build_object('method', 'cash', 'amount', 58800)),
      'totals', jsonb_build_object('subtotal', 56000, 'discount', 0, 'tax', 2800,
        'roundingAdjustment', 0, 'total', 58800)), terminal_token);
  if not exists (
    select 1 from public.open_orders
    where id = held_order_id and status = 'completed'
      and claim_expires_at is null and transaction_id = sale_id
  ) then
    raise exception 'E2E FAIL: held checkout did not complete + clear claim';
  end if;
  raise notice 'E2E PASS: F5 held trade checkout executed';

  -- Second terminal already took cash offline: recorded + flagged,
  -- never dead-lettered.
  sale_id := public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'e2e-b-held-duplicate', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', shift2_id,
      'openOrderId', held_order_id,
      'priceTier', 'wholesale',
      'transactionNumber', 'POS-E2E-B-DUP', 'createdAt', now(),
      'items', jsonb_build_array(
        jsonb_build_object('lineId', 'pack1', 'productId', product_id_value,
          'quantity', 1, 'unitPrice', 45000, 'unitType', 'pack', 'packSize', 10),
        jsonb_build_object('lineId', 'var1', 'productId', product_id_value,
          'variantId', variant_id_value, 'quantity', 2, 'unitPrice', 5500)),
      'payments', jsonb_build_array(jsonb_build_object('method', 'cash', 'amount', 58800)),
      'totals', jsonb_build_object('subtotal', 56000, 'discount', 0, 'tax', 2800,
        'roundingAdjustment', 0, 'total', 58800)), 'test-terminal-token-2');
  if not exists (
    select 1 from public.transactions
    where id = sale_id and metadata ->> 'duplicateHeldCheckout' = 'true'
  ) or not exists (
    select 1 from public.pos_audit_log
    where store_id = store_id_value and action = 'duplicate_held_checkout'
  ) then
    raise exception 'E2E FAIL: duplicate held checkout not recorded + flagged';
  end if;
  raise notice 'E2E PASS: F10 duplicate held checkout recorded + flagged, no dead letter';

  -- ---------------- F6: FEFO skips expired when fresh covers
  insert into public.products (id, store_id, name, sku, price, cost, stock)
    values (milk_id, store_id_value, 'Milk', 'MILK1', 2000, 1200, 20);
  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
    values (branch_id_value, store_id_value, milk_id, 20)
    on conflict (branch_id, product_id) do update set quantity = 20;
  insert into public.stock_items (store_id, branch_id, product_id, batch_number, expiry_date, quantity, status)
    values (store_id_value, branch_id_value, milk_id, 'OLD', yangon_today - 1, 5, 'available'),
           (store_id_value, branch_id_value, milk_id, 'FRESH', yangon_today + 30, 10, 'available');
  perform public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'e2e-b-fefo', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', shift_id_value,
      'transactionNumber', 'POS-E2E-B-FEFO', 'createdAt', now(),
      'items', jsonb_build_array(jsonb_build_object(
        'productId', milk_id, 'quantity', 3, 'unitPrice', 2000)),
      'payments', jsonb_build_array(jsonb_build_object('method', 'cash', 'amount', 6300)),
      'totals', jsonb_build_object('subtotal', 6000, 'discount', 0, 'tax', 300,
        'roundingAdjustment', 0, 'total', 6300)), terminal_token);
  select quantity into lot_qty from public.stock_items
    where product_id = milk_id and batch_number = 'OLD';
  if lot_qty <> 5 then
    raise exception 'E2E FAIL: expired lot consumed (%) while fresh covered the sale', lot_qty;
  end if;
  select quantity into lot_qty from public.stock_items
    where product_id = milk_id and batch_number = 'FRESH';
  if lot_qty <> 7 then
    raise exception 'E2E FAIL: fresh lot %, expected 7 after FEFO sale', lot_qty;
  end if;
  raise notice 'E2E PASS: F6 FEFO skips expired lots when fresh covers';

  -- Expired-only: blocked, then manager override path consumes expired.
  insert into public.products (id, store_id, name, sku, price, cost, stock)
    values (yogurt_id, store_id_value, 'Yogurt', 'YOG1', 1000, 500, 5);
  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
    values (branch_id_value, store_id_value, yogurt_id, 5)
    on conflict (branch_id, product_id) do update set quantity = 5;
  insert into public.stock_items (store_id, branch_id, product_id, batch_number, expiry_date, quantity, status)
    values (store_id_value, branch_id_value, yogurt_id, 'OLDY', yangon_today - 2, 5, 'available');
  begin
    perform public.record_offline_transaction(
      jsonb_build_object(
        'localId', 'e2e-b-expired-blocked', 'storeId', store_id_value,
        'branchId', branch_id_value, 'cashShiftId', shift_id_value,
        'transactionNumber', 'POS-E2E-B-EXP', 'createdAt', now(),
        'items', jsonb_build_array(jsonb_build_object(
          'productId', yogurt_id, 'quantity', 1, 'unitPrice', 1000)),
        'payments', jsonb_build_array(jsonb_build_object('method', 'cash', 'amount', 1050)),
        'totals', jsonb_build_object('subtotal', 1000, 'discount', 0, 'tax', 50,
          'roundingAdjustment', 0, 'total', 1050)), terminal_token);
    raise exception 'E2E FAIL: expired-only sale was not blocked';
  exception when others then
    if sqlerrm not like '%Expired stock cannot be sold%' then
      raise exception 'E2E FAIL: expired-only error is %', sqlerrm;
    end if;
  end;
  update public.stores set expired_sale_policy = 'manager_override'
    where id = store_id_value;
  perform public.record_offline_transaction(
    jsonb_build_object(
      'localId', 'e2e-b-expired-override', 'storeId', store_id_value,
      'branchId', branch_id_value, 'cashShiftId', shift_id_value,
      'expiryOverrideProductIds', jsonb_build_array(yogurt_id),
      'transactionNumber', 'POS-E2E-B-EXPO', 'createdAt', now(),
      'items', jsonb_build_array(jsonb_build_object(
        'productId', yogurt_id, 'quantity', 2, 'unitPrice', 1000)),
      'payments', jsonb_build_array(jsonb_build_object('method', 'cash', 'amount', 2100)),
      'totals', jsonb_build_object('subtotal', 2000, 'discount', 0, 'tax', 100,
        'roundingAdjustment', 0, 'total', 2100)), terminal_token);
  select quantity into lot_qty from public.stock_items
    where product_id = yogurt_id and batch_number = 'OLDY';
  if lot_qty <> 3 then
    raise exception 'E2E FAIL: manager-override expired lot %, expected 3', lot_qty;
  end if;
  update public.stores set expired_sale_policy = 'block' where id = store_id_value;
  raise notice 'E2E PASS: F6 expired-only blocked; manager override consumes expired';

  -- ---------------- F7: variant movement + transfer + reconciliation
  perform set_config('request.jwt.claim.sub', owner_id::text, true);
  select stock into stock_now from public.products where id = product_id_value;
  select stock into variant_stock_now from public.product_variants where id = variant_id_value;
  perform public.record_inventory_movement(jsonb_build_object(
    'id', 'c1111111-1111-4111-8111-111111111111',
    'storeId', store_id_value, 'branchId', branch_id_value,
    'productId', product_id_value, 'variantId', variant_id_value,
    'quantityChange', 2, 'movementType', 'adjustment',
    'reason', 'E2E variant count'));
  select stock into branch_stock_now from public.products where id = product_id_value;
  select quantity into branch_variant_now from public.branch_variant_inventory
    where branch_id = branch_id_value and variant_id = variant_id_value;
  if branch_stock_now <> stock_now + 2
    or branch_variant_now <> variant_stock_now + 2 then
    raise exception 'E2E FAIL: variant movement product % variant branch %',
      branch_stock_now, branch_variant_now;
  end if;

  insert into public.branches (id, store_id, name, is_active, is_default)
    values (branch2_id, store_id_value, 'Second', true, false);
  perform public.transfer_branch_inventory(
    store_id_value, branch_id_value, branch2_id, product_id_value, 1,
    'E2E variant transfer', variant_id_value);
  select quantity into branch_variant_now from public.branch_variant_inventory
    where branch_id = branch2_id and variant_id = variant_id_value;
  if branch_variant_now <> 1 then
    raise exception 'E2E FAIL: variant transfer destination branch variant %', branch_variant_now;
  end if;
  begin
    perform public.transfer_branch_inventory(
      store_id_value, branch_id_value, branch2_id, product_id_value,
      (select quantity from public.branch_inventory
       where branch_id = branch_id_value and product_id = product_id_value),
      'E2E plain transfer into variant portion');
    raise exception 'E2E FAIL: plain transfer moved variant portion';
  exception when others then
    if sqlerrm not like '%variant stock at the source branch%' then
      raise exception 'E2E FAIL: plain transfer guard error is %', sqlerrm;
    end if;
  end;
  raise notice 'E2E PASS: F7 variant movement/transfer move every stock level';

  select count(*) into drift_count
    from public.get_stock_reconciliation(store_id_value);
  if drift_count <> 0 then
    raise exception 'E2E FAIL: stock drift rows % after Batch B writers, expected 0', drift_count;
  end if;
  update public.products set stock = stock + 7 where id = tea_id;
  select count(*) into drift_count
    from public.get_stock_reconciliation(store_id_value);
  if drift_count <> 1 then
    raise exception 'E2E FAIL: reconciliation preview rows %, expected 1', drift_count;
  end if;
  fixed_count := public.reconcile_stock_derivation(store_id_value);
  select count(*) into drift_count
    from public.get_stock_reconciliation(store_id_value);
  select stock into stock_now from public.products where id = tea_id;
  if fixed_count < 1 or drift_count <> 0 or stock_now <> 9 then
    raise exception 'E2E FAIL: reconcile fixed % drift % tea stock %', fixed_count, drift_count, stock_now;
  end if;
  raise notice 'E2E PASS: F7 reconciliation previews + repairs derivation drift';

  -- ---------------- F8: Reports totals = Finances P&L formulas
  select * into report_row from public.get_report_totals(
    store_id_value, yangon_today - 1, yangon_today + 1, branch_id_value);
  select * into pl_row from public.get_financial_profit_loss(
    store_id_value, yangon_today - 1, yangon_today + 1, branch_id_value);
  if report_row.revenue <> pl_row.net_sales_revenue
    or report_row.cost_of_goods_sold <> pl_row.cost_of_goods_sold
    or report_row.gross_profit <> pl_row.gross_profit
    or report_row.transaction_count <> pl_row.transaction_count then
    raise exception 'E2E FAIL: report totals %/%/% vs P&L %/%/%',
      report_row.revenue, report_row.cost_of_goods_sold, report_row.transaction_count,
      pl_row.net_sales_revenue, pl_row.cost_of_goods_sold, pl_row.transaction_count;
  end if;
  perform set_config('request.jwt.claim.sub', '', true);
  raise notice 'E2E PASS: F8 report totals match Finances P&L exactly';
  raise notice 'BATCH B MONEY E2E: ALL PASSED';
end;
$$;
