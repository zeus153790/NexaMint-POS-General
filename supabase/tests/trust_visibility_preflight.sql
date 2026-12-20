-- Pre-flight for 20261220110000_trust_visibility_audit_observability.sql
--
-- Run in the Supabase SQL editor BEFORE applying the migration (staging
-- first, then production). Read-only. Take a manual backup/export first:
-- the project is on the Free plan with no PITR.

-- 1. Required objects exist. Expect every value true.
select
  to_regprocedure('public.verify_cashier_pin(uuid,text,text)') is not null
    as verify_pin_exists,
  to_regprocedure('public.save_cashier_profile(uuid,uuid,text,text,text,boolean,uuid[])') is not null
    as save_profile_exists,
  to_regclass('public.products') is not null as products_exists,
  to_regclass('public.store_members') is not null as store_members_exists,
  to_regclass('public.store_member_branches') is not null
    as store_member_branches_exists,
  to_regclass('public.cashier_terminal_devices') is not null
    as terminal_devices_exists,
  to_regclass('public.transaction_returns') is not null as returns_exists,
  to_regprocedure('app.can_manage_store_staff(uuid)') is not null
    as can_manage_exists,
  to_regprocedure('app.is_platform_admin()') is not null
    as is_platform_admin_exists;

-- 2. Drift anchors the migration guard checks. Expect true/true before
--    (pre-S2 bodies) — after applying, the S2 markers appear instead.
select
  pg_get_functiondef('public.verify_cashier_pin(uuid,text,text)'::regprocedure)
    like '%Cashier PIN is temporarily locked%' as verify_anchor_ok,
  pg_get_functiondef('public.save_cashier_profile(uuid,uuid,text,text,text,boolean,uuid[])'::regprocedure)
    like '%Assign this staff PIN to at least one active branch%' as save_anchor_ok;

-- 3. Not already applied (or already applied cleanly). Expect all false
--    before, all true after; anything mixed means a partial manual apply:
--    reconcile by hand before re-running.
select
  to_regclass('public.pos_audit_log') is not null as audit_table_exists,
  to_regclass('public.client_error_reports') is not null as error_table_exists,
  to_regprocedure('public.report_client_error(uuid,text,text,text,text,text,text)') is not null
    as report_rpc_exists,
  to_regprocedure('public.list_pos_audit_log(uuid,text,integer)') is not null
    as audit_list_rpc_exists,
  to_regprocedure('public.list_pos_returns(uuid,integer)') is not null
    as returns_list_rpc_exists,
  (
    select count(*) from pg_trigger
    where tgname in (
      'audit_product_price_cost', 'audit_store_member_change',
      'audit_store_member_branch_change', 'audit_terminal_device_change'
    ) and not tgisinternal
  ) as audit_trigger_count; -- expect 0 before, 4 after

-- 4. Existing duplicate PINs cannot be detected from hashes alone (bcrypt
--    salts differ), so this only sizes the exposure: active PIN staff per
--    shop. After the migration, any pre-existing duplicate surfaces as an
--    'ambiguous_pin_login' audit row + a failed login at the till; the
--    owner then gives one of the staff a new PIN (rejected if it collides
--    again). Expectation: review shops with many PIN staff first.
select member_row.store_id, count(*) as active_pin_staff
from public.store_members member_row
where member_row.role in ('cashier', 'manager')
  and member_row.is_active = true
  and member_row.pin_code_hash is not null
group by member_row.store_id
order by active_pin_staff desc;

-- 5. At least one active shop for the acceptance test
--    (trust_visibility_test.sql borrows it, rollback-wrapped).
select store_row.id as store_id, store_row.name, store_row.owner_user_id,
  app.default_store_branch(store_row.id) as default_branch_id
from public.stores store_row
join public.platform_clients client_row
  on client_row.store_id = store_row.id
  and client_row.is_active = true
  and (client_row.trial_ends_at is null or client_row.trial_ends_at >= now())
order by store_row.created_at
limit 5;
