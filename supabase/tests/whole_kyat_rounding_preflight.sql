-- Pre-flight for 20261219000000_add_whole_kyat_rounding.sql
--
-- Run this in the Supabase SQL editor BEFORE applying the migration, on
-- staging first and again on production. It only reads. Abort and reconcile
-- by hand if any check below is not exactly as described: the migration
-- redefines four functions in place, so a live body that has drifted from
-- the repository would otherwise be silently overwritten.

-- 1. The full sale/return wrapper chain must exist under these exact names.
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

-- 2. Drift anchors. Expect every value true before the migration, and
--    already_migrated true (instead of the anchor) if it was applied before.
select
  pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)
    like '%abs(stated_total - (computed_subtotal - stated_discount + stated_tax)) > 0.01%'
    as core_anchor_present,
  pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)
    like '%derived_rounding_adjustment%'
    as core_already_migrated,
  pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
    like '%abs(recorded_total - trusted_total) > 0.01%'
    as checkout_anchor_present,
  pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
    like '%trusted_rounded_total%'
    as checkout_already_migrated,
  pg_get_functiondef('public.save_open_order(uuid,uuid,integer,jsonb,text)'::regprocedure)
    like '%abs(payload_total - (payload_subtotal - payload_discount + payload_tax)) > 0.01%'
    as open_order_anchor_present,
  pg_get_functiondef('public.save_open_order(uuid,uuid,integer,jsonb,text)'::regprocedure)
    like '%payload_rounding_adjustment%'
    as open_order_already_migrated,
  pg_get_functiondef('public.process_pos_return_branch_unscoped(uuid,uuid,jsonb,text,text,text)'::regprocedure)
    like '%corrected_return_total := abs(return_sale.subtotal) + corrected_return_tax;%'
    as return_anchor_present,
  pg_get_functiondef('public.process_pos_return_branch_unscoped(uuid,uuid,jsonb,text,text,text)'::regprocedure)
    like '%corrected_return_rounding%'
    as return_already_migrated;

-- 3. Full live definitions of the four functions the migration replaces.
--    Save this output and diff it against the repository bodies named in the
--    migration header. Any difference beyond whitespace/formatting (extra
--    checks, different error messages, changed order) is drift: abort.
select pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)
  as live_core_base;
select pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
  as live_checkout_wrapper;
select pg_get_functiondef('public.save_open_order(uuid,uuid,integer,jsonb,text)'::regprocedure)
  as live_save_open_order;
select pg_get_functiondef('public.process_pos_return_branch_unscoped(uuid,uuid,jsonb,text,text,text)'::regprocedure)
  as live_return_wrapper;

-- 4. Column state. Expect no row before the migration; after it, one row
--    numeric(14,2), not null, default 0.
select column_name, data_type, numeric_precision, numeric_scale, is_nullable, column_default
from information_schema.columns
where table_schema = 'public'
  and table_name = 'transactions'
  and column_name = 'rounding_adjustment';

-- 5. Sanity: no recorded sale may already violate the new column range once
--    backfilled with 0, and fractional totals (legacy sales) are expected and
--    fine. This is informational only.
select
  count(*) as completed_sales,
  count(*) filter (where total <> round(total, 0)) as legacy_fractional_totals
from public.transactions
where status = 'completed'
  and coalesce(metadata ->> 'source', '') <> 'return';
