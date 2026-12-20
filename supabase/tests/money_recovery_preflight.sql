-- Pre-flight for 20261220100000_money_recovery_late_sync_and_return_idempotency.sql
--
-- Run this in the Supabase SQL editor BEFORE applying the migration, on
-- staging first and again on production. It only reads. Abort and reconcile
-- by hand if any check below is not exactly as described: the migration
-- redefines three functions in place, so a live body that has drifted from
-- the repository would otherwise be silently overwritten.

-- 1. The sale/return wrapper chain must exist under these exact names.
--    Expect 11 rows, one per name, no extra overloads.
select p.proname, pg_get_function_identity_arguments(p.oid) as arguments
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and (
    p.proname like 'record_offline_transaction%'
    or p.proname like 'process_pos_return%'
    or p.proname = 'save_open_order'
  )
order by p.proname, arguments;

-- 2. Drift anchors. Expect every *_anchor_present true before the migration;
--    after it, the *_already_migrated values are true instead (re-running
--    the migration is a no-op redefinition).
select
  pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)
    like '%derived_rounding_adjustment%'
    as core_rounding_present,
  pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)
    like '%s1_sorted_sale_lines%'
    as core_already_migrated,
  pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
    like '%trusted_rounded_total%'
    as checkout_rounding_present,
  pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
    like '%and shift.status = ''open''%'
    as checkout_shift_anchor_present,
  pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
    like '%is_late_shift_sync%'
    as checkout_already_migrated,
  pg_get_functiondef('public.process_pos_return(uuid,uuid,jsonb,text,text,text)'::regprocedure)
    like '%process_pos_return_customer_attribution_base%'
    as return_wrapper_anchor_present,
  pg_get_functiondef('public.process_pos_return(uuid,uuid,jsonb,text,text,text)'::regprocedure)
    like '%s1_return_idempotency%'
    as return_already_migrated;

-- 3. Full live definitions of the three functions the migration replaces.
--    Save this output and diff it against the repository bodies named in the
--    migration header (20261219000000 base + branch_unscoped,
--    20261009000000 outer process_pos_return). Any difference beyond
--    whitespace/formatting is drift: abort.
select pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)
  as live_core_base;
select pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
  as live_checkout_wrapper;
select pg_get_functiondef('public.process_pos_return(uuid,uuid,jsonb,text,text,text)'::regprocedure)
  as live_return_wrapper;

-- 4. Column/index state. Expect no rows before the migration; after it,
--    late_shift_sync boolean not null default false and client_return_id
--    uuid nullable.
select table_name, column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public'
  and (
    (table_name = 'transactions' and column_name = 'late_shift_sync')
    or (table_name = 'transaction_returns' and column_name = 'client_return_id')
  );

select indexname, indexdef
from pg_indexes
where schemaname = 'public'
  and indexname in (
    'idx_transactions_late_shift_sync',
    'idx_transaction_returns_store_client_return'
  );

-- 5. Informational: closed shifts already exist in any live shop, and sales
--    already recorded against them (there should be none before S1, because
--    the old RPC rejected them; a nonzero count means something else wrote
--    them and should be understood before applying).
select count(*) as sales_on_closed_shifts
from public.transactions transaction_row
join public.cash_shifts shift_row on shift_row.id = transaction_row.cash_shift_id
where shift_row.status = 'closed'
  and coalesce(transaction_row.metadata ->> 'source', '') <> 'return';
