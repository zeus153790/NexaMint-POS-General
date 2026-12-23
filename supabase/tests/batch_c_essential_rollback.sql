-- EMERGENCY rollback for 20261223020000_batch_c_essential_product_security.sql.
-- Keeps all data (approvals, owner shifts, quick-added products, sales).
-- Restores the pre-Batch-C behaviour: cashier manual items ungated,
-- owner cannot sell, quick-add/owner-shift RPCs removed, anon EXECUTE
-- restored on the 12 owner RPCs. Prefer fixing forward; use only if
-- Batch C breaks the till. Re-applying the Batch C migration afterwards
-- restores the gates (wrapper patches re-apply cleanly).
--
-- NOTE: the sale wrapper is restored by re-running the Batch B migration
-- file (20261223010000) after this script, which recreates
-- record_offline_transaction_branch_unscoped / _base without the Batch C
-- patches. Run order: this file, then Batch B migration, then verify a
-- normal cashier sale.

drop function if exists public.approve_terminal_manual_item(uuid, text, text, numeric);
drop function if exists public.create_terminal_quick_product(uuid, text, text, jsonb);
drop function if exists public.get_active_owner_cash_shift(uuid, uuid);
drop function if exists public.open_owner_cash_shift(uuid, uuid, numeric, text);
drop function if exists public.close_owner_cash_shift(uuid, uuid, numeric, text);
-- app.mint_manager_approval / app.verify_manager_pin and the purpose /
-- owner_user_id columns stay: harmless, and dropping them would lose
-- approval/shift history. approve_terminal_discount keeps delegating to
-- the mint (behaviour identical to U2).

do $$
declare
  fn text;
begin
  foreach fn in array array[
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
  ] loop
    if to_regprocedure(fn) is not null then
      execute format('grant execute on function %s to anon', fn);
    end if;
  end loop;
end $$;
