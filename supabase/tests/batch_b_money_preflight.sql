-- Preflight for 20261223010000_batch_b_high_money_fixes.sql (read-only).
-- Run in the Supabase SQL editor BEFORE the migration. Expected:
--   * batch_b_already_applied = false on first run (true = safe re-run)
--   * batch_a_applied may be true OR false: Batch B is order-safe either
--     way, but BOTH migrations must be applied before pilot.
--   * negative_branch_variant_rows = 0 ideally; if > 0 the new >= 0
--     check stays NOT VALID (new writes still guarded) -- reconcile the
--     rows after the migration, do not delete them.
--   * drift_* counts show existing stock derivation drift. The
--     migration does NOT rewrite it; after applying, use Inventory ->
--     Repair totals (owner) or reconcile_stock_derivation.
--   * every patch_* boolean = true: live bodies match the repository
--     definitions the migration replaces. False = drift; the migration
--     will raise rather than overwrite -- reconcile by hand first.
select
  to_regprocedure('public.claim_open_order(uuid,uuid,text)') is not null
    as batch_b_already_applied,
  to_regprocedure('app.post_return_credit_to_khaata(uuid,uuid)') is not null
    as batch_a_applied,
  (select count(*) from public.branch_variant_inventory where quantity < 0)
    as negative_branch_variant_rows,
  (select count(*) from public.products product_row
   where product_row.stock is distinct from coalesce((
     select sum(inventory.quantity) from public.branch_inventory inventory
     where inventory.product_id = product_row.id), 0))
    as drift_product_global_vs_branch,
  (select count(*) from public.product_variants variant_row
   where variant_row.stock is distinct from coalesce((
     select sum(inventory.quantity) from public.branch_variant_inventory inventory
     where inventory.variant_id = variant_row.id), 0))
    as drift_variant_global_vs_branch,
  position('variant_wholesale_price' in
    pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)) > 0
    as patch_sale_base,
  position('expiry_overridden' in
    pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)) > 0
    as patch_sale_wrapper,
  position('payload_rounding_adjustment' in
    pg_get_functiondef('public.save_open_order(uuid,uuid,integer,jsonb,text)'::regprocedure)) > 0
    as patch_save_open_order,
  position('canonical_order_items' in
    pg_get_functiondef('public.record_offline_transaction(jsonb,text)'::regprocedure)) > 0
    as patch_held_checkout,
  position('previous_branch_stock' in
    pg_get_functiondef('public.save_product_variant(uuid,uuid,uuid,uuid,text,text,text,numeric,numeric,numeric,boolean)'::regprocedure)) > 0
    as patch_save_product_variant;
