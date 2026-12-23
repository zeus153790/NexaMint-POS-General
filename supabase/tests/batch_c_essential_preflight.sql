-- Preflight for 20261223020000_batch_c_essential_product_security.sql
-- (read-only). Run in the Supabase SQL editor BEFORE the migration.
-- Apply order: Batch A, then Batch B, then Batch C.
-- Expected:
--   * batch_a_applied = true AND batch_b_applied = true (apply those
--     first if false; Batch C patches the Batch B sale wrapper and
--     aborts loudly on drift rather than guessing)
--   * batch_c_already_applied = false on first run (true = safe re-run)
--   * patch_sale_wrapper / patch_sale_base = true
--   * anon_executable_owner_rpcs lists how many of the 12 audit RPCs
--     anon can still execute (expected 12 before, 0 after)
select
  to_regprocedure('app.post_return_credit_to_khaata(uuid,uuid)') is not null
    as batch_a_applied,
  to_regprocedure('public.claim_open_order(uuid,uuid,text)') is not null
    as batch_b_applied,
  to_regprocedure('public.approve_terminal_manual_item(uuid,text,text,numeric)') is not null
    as batch_c_already_applied,
  position('expiry_overridden' in
    pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)) > 0
    as patch_sale_wrapper,
  position('wholesale_allowed := terminal_role' in
    pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)) > 0
    as patch_sale_base,
  (select count(*) from unnest(array[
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
    'public.transfer_branch_inventory(uuid, uuid, uuid, uuid, numeric, text, uuid)'
  ]) as fn
  where has_function_privilege('anon', fn, 'execute'))
    as anon_executable_owner_rpcs;
