-- Terminal JWT + Realtime acceptance test.
--
-- Run in the Supabase SQL editor AFTER applying
-- 20261220000000_terminal_jwt_realtime.sql (staging first). Everything runs
-- in one transaction that is rolled back, so no fixture survives. It
-- borrows the first active shop and builds its own branch, cashier,
-- terminal device, and session. Every case prints PASS; any failure raises
-- and aborts.
--
-- Cases:
--   1 identity RPC returns the session identity for a valid token
--   2 identity RPC returns nothing for a wrong token / wrong store
--   3 identity RPC is not executable by anon or authenticated
--   4 terminal claims: own store topic allowed, own branch topic allowed
--   5 terminal claims: other store topic denied, other branch denied
--   6 terminal claims: revoked device / inactive staff denied at join
--   7 no claims (anon-shaped) denied; malformed topic denied
--   8 owner claims: own store/branch topics allowed, other store denied
--   9 broadcast triggers exist on all four tables; payload builder never
--     references cost/unitCost/total columns
--  10 realtime.messages policy exists for authenticated SELECT broadcast

begin;

do $$
declare
  test_store_id uuid;
  test_branch_id uuid;
  other_branch_id uuid;
  other_store_id uuid;
  owner_user_id uuid;
  cashier_member_id uuid;
  device_id uuid;
  session_id uuid;
  identity_row record;
  claims jsonb;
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

  select store_row.id into other_store_id
  from public.stores store_row
  where store_row.id <> test_store_id
  order by store_row.created_at
  limit 1;
  other_store_id := coalesce(other_store_id, gen_random_uuid());

  insert into public.branches (store_id, name, is_active, is_default)
  values (test_store_id, 'Realtime Test Branch 2', true, false)
  returning id into other_branch_id;

  insert into public.store_members (store_id, name, role)
  values (test_store_id, 'Realtime Test Cashier', 'cashier')
  returning id into cashier_member_id;
  insert into public.store_member_branches (store_id, branch_id, member_id)
  values (test_store_id, test_branch_id, cashier_member_id);

  insert into public.cashier_terminal_devices (store_id, branch_id, label, token_hash)
  values (test_store_id, test_branch_id, 'Realtime Test Terminal',
    encode(extensions.digest('realtime-test-device', 'sha256'), 'hex'))
  returning id into device_id;

  insert into public.cashier_terminal_sessions
    (store_id, branch_id, device_id, member_id, token_hash, expires_at)
  values (test_store_id, test_branch_id, device_id, cashier_member_id,
    encode(extensions.digest('realtime-test-session-token', 'sha256'), 'hex'),
    now() + interval '1 day')
  returning id into session_id;

  -- 1. Valid token -> identity with session expiry.
  select * into identity_row
  from public.get_terminal_session_identity(test_store_id, 'realtime-test-session-token');
  if identity_row.member_id is distinct from cashier_member_id
    or identity_row.branch_id is distinct from test_branch_id
    or identity_row.device_id is distinct from device_id
    or identity_row.session_expires_at is null then
    raise exception 'FAIL 1: identity RPC did not return the session identity';
  end if;
  raise notice 'PASS 1 identity RPC valid token';

  -- 2. Wrong token and wrong store -> no row (mint must fail closed).
  if exists (
    select 1 from public.get_terminal_session_identity(test_store_id, 'wrong-token')
  ) then
    raise exception 'FAIL 2a: wrong token returned an identity';
  end if;
  if exists (
    select 1 from public.get_terminal_session_identity(other_store_id, 'realtime-test-session-token')
  ) then
    raise exception 'FAIL 2b: wrong store returned an identity';
  end if;
  raise notice 'PASS 2 identity RPC wrong token/store';

  -- 3. Only service_role may execute the identity RPC.
  if has_function_privilege('anon',
      'public.get_terminal_session_identity(uuid,text)', 'execute')
    or has_function_privilege('authenticated',
      'public.get_terminal_session_identity(uuid,text)', 'execute') then
    raise exception 'FAIL 3: identity RPC executable by anon/authenticated';
  end if;
  if not has_function_privilege('service_role',
      'public.get_terminal_session_identity(uuid,text)', 'execute') then
    raise exception 'FAIL 3: identity RPC not executable by service_role';
  end if;
  raise notice 'PASS 3 identity RPC privileges';

  -- Terminal JWT claims exactly as mint-terminal-session builds them.
  claims := jsonb_build_object(
    'aud', 'authenticated',
    'role', 'authenticated',
    'sub', cashier_member_id,
    'pos_terminal', true,
    'store_id', test_store_id,
    'branch_id', test_branch_id,
    'terminal_id', device_id,
    'staff_id', cashier_member_id,
    'staff_role', 'cashier',
    'terminal_session_id', session_id
  );
  perform set_config('request.jwt.claims', claims::text, true);

  -- 4. Own store + own branch topics allowed.
  if not app.pos_realtime_topic_allowed('pos:store:' || test_store_id::text) then
    raise exception 'FAIL 4a: own store topic denied';
  end if;
  if not app.pos_realtime_topic_allowed('pos:branch:' || test_branch_id::text) then
    raise exception 'FAIL 4b: own branch topic denied';
  end if;
  raise notice 'PASS 4 terminal own topics';

  -- 5. Other store / other branch denied.
  if app.pos_realtime_topic_allowed('pos:store:' || other_store_id::text) then
    raise exception 'FAIL 5a: other store topic allowed';
  end if;
  if app.pos_realtime_topic_allowed('pos:branch:' || other_branch_id::text) then
    raise exception 'FAIL 5b: other branch topic allowed';
  end if;
  raise notice 'PASS 5 terminal foreign topics denied';

  -- 6. Revoked device, then inactive staff, denied at join time.
  update public.cashier_terminal_devices
  set is_active = false, revoked_at = now()
  where id = device_id;
  if app.pos_realtime_topic_allowed('pos:branch:' || test_branch_id::text) then
    raise exception 'FAIL 6a: revoked device still allowed';
  end if;
  update public.cashier_terminal_devices
  set is_active = true, revoked_at = null
  where id = device_id;
  update public.store_members set is_active = false where id = cashier_member_id;
  if app.pos_realtime_topic_allowed('pos:branch:' || test_branch_id::text) then
    raise exception 'FAIL 6b: inactive staff still allowed';
  end if;
  update public.store_members set is_active = true where id = cashier_member_id;
  raise notice 'PASS 6 revocation blocks join';

  -- 7. No claims / malformed topic denied.
  perform set_config('request.jwt.claims', '', true);
  if app.pos_realtime_topic_allowed('pos:store:' || test_store_id::text) then
    raise exception 'FAIL 7a: claimless caller allowed';
  end if;
  perform set_config('request.jwt.claims', claims::text, true);
  if app.pos_realtime_topic_allowed('pos:store:not-a-uuid')
    or app.pos_realtime_topic_allowed('room:1')
    or app.pos_realtime_topic_allowed(null) then
    raise exception 'FAIL 7b: malformed topic allowed';
  end if;
  raise notice 'PASS 7 anon/malformed denied';

  -- 8. Owner JWT (no pos_terminal claim, sub = owner auth user).
  perform set_config('request.jwt.claims', jsonb_build_object(
    'aud', 'authenticated',
    'role', 'authenticated',
    'sub', owner_user_id,
    'app_metadata', jsonb_build_object('role', 'owner')
  )::text, true);
  if not app.pos_realtime_topic_allowed('pos:store:' || test_store_id::text) then
    raise exception 'FAIL 8a: owner store topic denied';
  end if;
  if not app.pos_realtime_topic_allowed('pos:branch:' || other_branch_id::text) then
    raise exception 'FAIL 8b: owner other-branch topic denied';
  end if;
  if app.pos_realtime_topic_allowed('pos:store:' || other_store_id::text) then
    raise exception 'FAIL 8c: owner foreign store topic allowed';
  end if;
  raise notice 'PASS 8 owner topics';

  -- 9. Triggers on all four tables; payload builder references no
  --    sensitive columns.
  if (
    select count(*) from pg_trigger
    where tgname = 'broadcast_pos_change' and not tgisinternal
      and tgrelid in (
        'public.open_orders'::regclass,
        'public.products'::regclass,
        'public.branch_inventory'::regclass,
        'public.cash_shifts'::regclass
      )
  ) <> 4 then
    raise exception 'FAIL 9a: broadcast triggers missing';
  end if;
  if pg_get_functiondef('app.broadcast_pos_change()'::regprocedure)
      ~* '(cost|unitcost|total|expected_cash|items)' then
    raise exception 'FAIL 9b: broadcast payload references sensitive columns';
  end if;
  raise notice 'PASS 9 triggers + minimal payload';

  -- 10. Policy shape.
  if not exists (
    select 1 from pg_policies
    where schemaname = 'realtime'
      and tablename = 'messages'
      and policyname = 'pos realtime broadcast read'
      and cmd = 'SELECT'
      and 'authenticated' = any (roles)
  ) then
    raise exception 'FAIL 10: realtime.messages policy missing/misshaped';
  end if;
  raise notice 'PASS 10 realtime policy';

  raise notice 'ALL PASSED terminal realtime';
end;
$$;

rollback;
