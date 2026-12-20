-- Defense in depth: owner/admin-only RPCs must not be executable by anon.
--
-- These functions already check can_manage_store_staff / owner access
-- internally, but Supabase default privileges grant EXECUTE to anon on new
-- public functions, so an unauthenticated caller could reach them and probe
-- error paths. Frontend verification (2026-12-20): every caller is an
-- owner-authenticated panel (StaffManager, BranchManager, CounterManager,
-- SupplierManager, PaymentOperationsPanel, ShopSettingsPanel, ProductManager
-- via update_product_catalog) or LockScreen terminal registration, which
-- requires ownerAuthenticatedClientId === activeClient.id before calling
-- register_cashier_terminal_device. Cashier terminal (anon + terminal token)
-- paths use separate RPCs (verify_cashier_pin, get_terminal_catalog,
-- record_offline_transaction, save_open_order, ...) and are NOT touched here.
--
-- Task-name mapping: assign_cashier_terminal_device =
-- register_cashier_terminal_device; create_store_counter = save_store_counter
-- (upsert); delete_product_catalog has no separate RPC (catalog edits/deletes
-- go through update_product_catalog); owner store-members listing =
-- list_cashier_profiles.
--
-- Idempotent: safe to re-run. unlock_cashier_terminal_pin_lock was already
-- revoked from anon manually on live; included so fresh installs match.

do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.register_cashier_terminal_device(uuid, text, uuid)',
    'public.revoke_cashier_terminal_device(uuid, uuid)',
    'public.list_cashier_terminal_devices(uuid)',
    'public.save_cashier_profile(uuid, uuid, text, text, text, boolean, uuid[])',
    'public.list_cashier_profiles(uuid)',
    'public.save_store_branch(uuid, uuid, text, text, text, text, boolean)',
    'public.save_store_counter(uuid, uuid, text, text)',
    'public.retire_store_counter(uuid, uuid, uuid)',
    'public.save_store_payment_account(uuid, uuid, uuid, text, text, text, text, boolean, boolean)',
    'public.save_store_supplier(uuid, uuid, text, text, text, text, text, boolean)',
    'public.save_wallet_reconciliation(uuid, uuid, uuid, date, numeric, text)',
    'public.update_product_catalog(jsonb)',
    'public.update_store_checkout_settings(uuid, numeric)',
    'public.unlock_cashier_terminal_pin_lock(uuid, uuid)'
  ] loop
    if to_regprocedure(fn) is null then
      raise exception 'expected owner RPC missing: %', fn;
    end if;
    execute format('revoke execute on function %s from anon, public', fn);
    execute format('grant execute on function %s to authenticated', fn);
  end loop;
end $$;
