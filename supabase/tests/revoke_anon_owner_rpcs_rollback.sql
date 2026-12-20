-- Rollback for 20261220140000_revoke_anon_owner_rpcs.sql.
-- Restores anon EXECUTE on owner RPCs (previous state). Only use if an
-- owner flow breaks and the cause is confirmed to be this revocation.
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
    if to_regprocedure(fn) is not null then
      execute format('grant execute on function %s to anon', fn);
    end if;
  end loop;
end $$;
