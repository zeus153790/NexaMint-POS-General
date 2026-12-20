-- Pre-flight for 20261220000000_terminal_jwt_realtime.sql
--
-- Run in the Supabase SQL editor BEFORE applying the migration (staging
-- first, then production). Read-only. Take a manual backup/export first:
-- the project is on the Free plan with no PITR. This migration only adds
-- one RPC, one policy helper + policy, and four triggers; it does not
-- alter existing tables, grants, or policies, so drift risk is low -- but
-- confirm the anchors below before applying.

-- 1. Required objects exist. Expect every value true.
select
  to_regclass('realtime.messages') is not null as realtime_messages_exists,
  to_regprocedure('app.cashier_terminal_identity(uuid,text)') is not null
    as terminal_identity_exists,
  to_regclass('public.open_orders') is not null as open_orders_exists,
  to_regclass('public.branch_inventory') is not null as branch_inventory_exists,
  to_regclass('public.cash_shifts') is not null as cash_shifts_exists,
  to_regclass('public.products') is not null as products_exists;

-- 2. Not already applied (or already applied cleanly). Expect all false
--    before, all true after; anything mixed means a partial manual apply:
--    reconcile by hand before re-running.
select
  to_regprocedure('public.get_terminal_session_identity(uuid,text)') is not null
    as identity_rpc_exists,
  to_regprocedure('app.pos_realtime_topic_allowed(text)') is not null
    as topic_helper_exists,
  exists (
    select 1 from pg_policies
    where schemaname = 'realtime'
      and tablename = 'messages'
      and policyname = 'pos realtime broadcast read'
  ) as realtime_policy_exists,
  (
    select count(*) from pg_trigger
    where tgname = 'broadcast_pos_change' and not tgisinternal
  ) as broadcast_trigger_count; -- expect 0 before, 4 after

-- 3. Existing realtime.messages policies (review: a pre-existing permissive
--    SELECT policy such as using(true) would defeat topic scoping, because
--    permissive policies are OR-ed. Remove or tighten any such policy
--    before relying on private topics.)
select policyname, cmd, roles, qual
from pg_policies
where schemaname = 'realtime' and tablename = 'messages'
order by policyname;

-- 4. Cost-leak guard: terminal JWTs must NOT gain base-table access from
--    this migration. Expect no SELECT policy mentioning pos_terminal on
--    these tables, before or after.
select schemaname, tablename, policyname, cmd
from pg_policies
where schemaname = 'public'
  and tablename in ('products', 'open_orders', 'branch_inventory', 'cash_shifts')
order by tablename, policyname;

-- 5. At least one active shop with a default branch for the acceptance
--    test (terminal_realtime_test.sql borrows it, rollback-wrapped).
select store_row.id as store_id, store_row.name,
  app.default_store_branch(store_row.id) as default_branch_id
from public.stores store_row
join public.platform_clients client_row
  on client_row.store_id = store_row.id
  and client_row.is_active = true
  and (client_row.trial_ends_at is null or client_row.trial_ends_at >= now())
order by store_row.created_at
limit 5;
