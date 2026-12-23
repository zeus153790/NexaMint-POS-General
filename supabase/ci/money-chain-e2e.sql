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
