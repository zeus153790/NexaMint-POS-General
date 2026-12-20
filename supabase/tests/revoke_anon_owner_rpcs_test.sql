-- Acceptance test for 20261220140000_revoke_anon_owner_rpcs.sql.
-- Raises on any failure; prints ALL PASSED on success. Read-only.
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
      raise exception 'owner RPC missing: %', fn;
    end if;
    if has_function_privilege('anon', fn, 'execute') then
      raise exception 'anon can still execute owner RPC: %', fn;
    end if;
    if not has_function_privilege('authenticated', fn, 'execute') then
      raise exception 'authenticated lost execute on owner RPC: %', fn;
    end if;
  end loop;

  -- Cashier terminal RPCs must remain anon-executable (terminal token auth).
  foreach fn in array array[
    'public.verify_cashier_pin(uuid, text, text)',
    'public.get_terminal_catalog(uuid, text)',
    'public.record_offline_transaction(jsonb, text)'
  ] loop
    if not has_function_privilege('anon', fn, 'execute') then
      raise exception 'terminal RPC lost anon execute (cashier breakage): %', fn;
    end if;
  end loop;

  raise notice 'ALL PASSED';
end $$;
