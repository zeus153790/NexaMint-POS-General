-- Batch S2 trust & visibility acceptance test.
--
-- Run in the Supabase SQL editor AFTER applying
-- 20261220110000_trust_visibility_audit_observability.sql (staging first).
-- Everything runs in one transaction that is rolled back, so no fixture
-- survives. It borrows the first active shop and impersonates its owner.
-- Every case prints PASS; any failure raises and aborts.
--
-- Cases:
--   1 duplicate PIN for a second active staff is rejected
--   2 same PIN as an INACTIVE staff member is allowed
--   3 unique PIN creates; re-saving own PIN is allowed
--   4 ambiguous PIN login returns no session, bumps lockout, audit-logs
--   5 unique PIN login still works
--   6 price + cost changes are audit-logged with before/after
--   7 staff PIN/role/branch + terminal register/revoke are audit-logged
--   8 client error beacon inserts, dedupes, caps size, nulls unknown store
--   9 owner Activity reads: audit filter + returns list
--  10 grants: beacon anon-executable; reads/tables not anon-readable

begin;

do $$
declare
  test_store_id uuid;
  test_branch_id uuid;
  owner_user_id uuid;
  member_a uuid;
  member_b uuid;
  device_id uuid;
  product_id uuid;
  original_tx_id uuid;
  return_tx_id uuid;
  row_count integer;
  error_text text;
  suffix text := substr(md5(random()::text), 1, 8);
begin
  select store_row.id, store_row.owner_user_id
  into test_store_id, owner_user_id
  from public.stores store_row
  join public.platform_clients client_row
    on client_row.store_id = store_row.id
    and client_row.is_active = true
    and (client_row.trial_ends_at is null or client_row.trial_ends_at >= now())
  order by store_row.created_at
  limit 1;
  if test_store_id is null then
    raise exception 'No active shop found: provision a test shop first';
  end if;
  test_branch_id := app.default_store_branch(test_store_id);

  perform set_config('request.jwt.claim.sub', owner_user_id::text, true);
  perform set_config('request.jwt.claims',
    jsonb_build_object('sub', owner_user_id, 'role', 'authenticated')::text, true);

  -- Fixture: staff A with PIN 1357 (via the real RPC).
  select saved.id into member_a
  from public.save_cashier_profile(
    test_store_id, null, 'S2 Test A ' || suffix, 'cashier', '1357', true,
    array[test_branch_id]
  ) saved;

  -- 1: duplicate PIN rejected.
  begin
    perform public.save_cashier_profile(
      test_store_id, null, 'S2 Test Dup ' || suffix, 'manager', '1357', true,
      array[test_branch_id]
    );
    raise exception 'FAIL 1: duplicate PIN was accepted';
  exception when others then
    error_text := sqlerrm;
    if error_text not like '%DUPLICATE_STAFF_PIN%' then
      raise exception 'FAIL 1: unexpected error: %', error_text;
    end if;
  end;
  raise notice 'PASS 1 duplicate PIN rejected';

  -- 2: same PIN while inactive is allowed.
  select saved.id into member_b
  from public.save_cashier_profile(
    test_store_id, null, 'S2 Test B ' || suffix, 'cashier', '1357', false,
    array[test_branch_id]
  ) saved;
  if member_b is null then
    raise exception 'FAIL 2: inactive duplicate PIN was rejected';
  end if;
  raise notice 'PASS 2 inactive duplicate PIN allowed';

  -- 3: unique PIN + re-save own PIN allowed.
  perform public.save_cashier_profile(
    test_store_id, member_b, 'S2 Test B ' || suffix, 'cashier', '2468', true,
    array[test_branch_id]
  );
  perform public.save_cashier_profile(
    test_store_id, member_a, 'S2 Test A ' || suffix, 'cashier', '1357', true,
    array[test_branch_id]
  );
  raise notice 'PASS 3 unique PIN and own-PIN re-save allowed';

  -- 4: ambiguous login. Force a pre-S2 style duplicate directly, then try
  -- to log in on a registered device: no session, lockout bump, audit row.
  update public.store_members member_row
  set pin_code_hash = extensions.crypt('9999', extensions.gen_salt('bf', 10))
  where member_row.id in (member_a, member_b);
  insert into public.cashier_terminal_devices (store_id, branch_id, label, token_hash)
  values (test_store_id, test_branch_id, 'S2 Test Terminal ' || suffix,
    encode(extensions.digest('s2-test-device-' || suffix, 'sha256'), 'hex'))
  returning id into device_id;

  select count(*) into row_count
  from public.verify_cashier_pin(test_store_id, '9999', 's2-test-device-' || suffix);
  if row_count <> 0 then
    raise exception 'FAIL 4: ambiguous PIN returned a session';
  end if;
  select device_row.failed_pin_attempts into row_count
  from public.cashier_terminal_devices device_row where device_row.id = device_id;
  if row_count < 1 then
    raise exception 'FAIL 4: ambiguous PIN did not bump failed attempts';
  end if;
  select count(*) into row_count
  from public.pos_audit_log audit_row
  where audit_row.store_id = test_store_id
    and audit_row.action = 'ambiguous_pin_login'
    and audit_row.entity_id = device_id;
  if row_count <> 1 then
    raise exception 'FAIL 4: ambiguous PIN audit row missing';
  end if;
  raise notice 'PASS 4 ambiguous PIN blocked, counted, audit-logged';

  -- 5: unique PIN login still works.
  update public.store_members member_row
  set pin_code_hash = extensions.crypt('1357', extensions.gen_salt('bf', 10))
  where member_row.id = member_a;
  update public.store_members member_row
  set pin_code_hash = extensions.crypt('2468', extensions.gen_salt('bf', 10))
  where member_row.id = member_b;
  select count(*) into row_count
  from public.verify_cashier_pin(test_store_id, '1357', 's2-test-device-' || suffix)
  where valid = true and cashier_id = member_a;
  if row_count <> 1 then
    raise exception 'FAIL 5: unique PIN login failed';
  end if;
  raise notice 'PASS 5 unique PIN login works';

  -- 6: price/cost audit.
  insert into public.products (store_id, name, sku, price, cost)
  values (test_store_id, 'S2 Test Product ' || suffix, 'S2-' || suffix, 1000, 600)
  returning id into product_id;
  update public.products product_row
  set price = 1200, cost = 650
  where product_row.id = product_id;
  select count(*) into row_count
  from public.pos_audit_log audit_row
  where audit_row.entity_id = product_id
    and ((audit_row.action = 'price_changed'
          and audit_row.before_data ->> 'price' = '1000.00'
          and audit_row.after_data ->> 'price' = '1200.00')
      or (audit_row.action = 'cost_changed'
          and audit_row.before_data ->> 'cost' = '600.00'
          and audit_row.after_data ->> 'cost' = '650.00'));
  if row_count <> 2 then
    raise exception 'FAIL 6: price/cost audit rows = %', row_count;
  end if;
  raise notice 'PASS 6 price/cost changes audit-logged';

  -- 7: staff + terminal audit rows exist from the RPC calls above.
  select count(*) into row_count
  from public.pos_audit_log audit_row
  where audit_row.store_id = test_store_id
    and audit_row.action in (
      'staff_created', 'staff_pin_changed', 'staff_branch_assigned',
      'terminal_registered'
    );
  if row_count < 4 then
    raise exception 'FAIL 7: staff/terminal audit rows = %', row_count;
  end if;
  perform public.revoke_cashier_terminal_device(test_store_id, device_id);
  select count(*) into row_count
  from public.pos_audit_log audit_row
  where audit_row.action = 'terminal_revoked' and audit_row.entity_id = device_id;
  if row_count <> 1 then
    raise exception 'FAIL 7: terminal_revoked audit row missing';
  end if;
  -- No PIN hash material anywhere in the log.
  select count(*) into row_count
  from public.pos_audit_log audit_row
  where audit_row.store_id = test_store_id
    and (coalesce(audit_row.before_data::text, '') like '%$2%'
      or coalesce(audit_row.after_data::text, '') like '%$2%');
  if row_count <> 0 then
    raise exception 'FAIL 7: PIN hash material found in audit log';
  end if;
  raise notice 'PASS 7 staff/terminal audit-logged, no PIN hashes';

  -- 8: error beacon insert + dedupe + caps + unknown store.
  if not public.report_client_error(
    test_store_id, 'window', 'S2 test boom ' || suffix,
    repeat('x', 9000), '/pos', 'test-agent', 's2-fp-' || suffix
  ) then
    raise exception 'FAIL 8: beacon insert returned false';
  end if;
  perform public.report_client_error(
    test_store_id, 'window', 'S2 test boom ' || suffix,
    null, '/pos', 'test-agent', 's2-fp-' || suffix
  );
  select report_row.occurrence_count into row_count
  from public.client_error_reports report_row
  where report_row.fingerprint = 's2-fp-' || suffix;
  if row_count <> 2 then
    raise exception 'FAIL 8: dedupe occurrence_count = %', row_count;
  end if;
  select length(report_row.stack) into row_count
  from public.client_error_reports report_row
  where report_row.fingerprint = 's2-fp-' || suffix;
  if row_count > 4000 then
    raise exception 'FAIL 8: stack not capped (%)', row_count;
  end if;
  perform public.report_client_error(
    gen_random_uuid(), 'window', 'S2 unknown store ' || suffix,
    null, null, null, 's2-fp-unknown-' || suffix
  );
  select count(*) into row_count
  from public.client_error_reports report_row
  where report_row.fingerprint = 's2-fp-unknown-' || suffix
    and report_row.store_id is null;
  if row_count <> 1 then
    raise exception 'FAIL 8: unknown store not nulled';
  end if;
  raise notice 'PASS 8 error beacon insert/dedupe/caps';

  -- 9: owner Activity reads.
  select count(*) into row_count
  from public.list_pos_audit_log(test_store_id, 'price', 50) audit_row
  where audit_row.entity_id = product_id;
  if row_count <> 2 then
    raise exception 'FAIL 9: price filter returned % rows', row_count;
  end if;
  insert into public.transactions (store_id, member_id, transaction_number, total)
  values (test_store_id, member_a, 'S2-ORIG-' || suffix, 5000)
  returning id into original_tx_id;
  insert into public.transactions (store_id, member_id, transaction_number, total)
  values (test_store_id, member_a, 'S2-RET-' || suffix, -1500)
  returning id into return_tx_id;
  insert into public.transaction_returns (
    store_id, original_transaction_id, return_transaction_id, member_id,
    reason, refund_method
  )
  values (test_store_id, original_tx_id, return_tx_id, member_a,
    'S2 test return', 'cash');
  select count(*) into row_count
  from public.list_pos_returns(test_store_id, 50) return_row
  where return_row.original_receipt_number = 'S2-ORIG-' || suffix
    and return_row.refund_total = 1500
    and return_row.member_name like 'S2 Test A%';
  if row_count <> 1 then
    raise exception 'FAIL 9: returns list row missing';
  end if;
  raise notice 'PASS 9 owner Activity reads (audit filter + returns)';

  -- 10: grants.
  if not has_function_privilege('anon',
      'public.report_client_error(uuid,text,text,text,text,text,text)', 'execute') then
    raise exception 'FAIL 10: anon cannot execute report_client_error';
  end if;
  if has_function_privilege('anon',
      'public.list_pos_audit_log(uuid,text,integer)', 'execute')
    or has_function_privilege('anon',
      'public.list_pos_returns(uuid,integer)', 'execute')
    or has_function_privilege('anon',
      'public.list_client_error_reports(uuid,integer)', 'execute') then
    raise exception 'FAIL 10: anon can execute an owner read RPC';
  end if;
  if has_table_privilege('anon', 'public.pos_audit_log', 'select')
    or has_table_privilege('anon', 'public.client_error_reports', 'select')
    or has_table_privilege('authenticated', 'public.pos_audit_log', 'select')
    or has_table_privilege('authenticated', 'public.client_error_reports', 'select') then
    raise exception 'FAIL 10: direct table select granted';
  end if;
  raise notice 'PASS 10 grants are least-privilege';

  raise notice 'ALL S2 TRUST & VISIBILITY CASES PASSED';
end;
$$;

rollback;
