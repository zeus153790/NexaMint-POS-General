-- Preflight for 20261220140000_revoke_anon_owner_rpcs.sql (read-only).
-- Expect: every owner RPC exists; anon_execute may be true (that is the gap
-- this migration closes) except unlock_cashier_terminal_pin_lock (already
-- revoked manually on live 2026-12-20); authenticated_execute true;
-- terminal RPCs anon_execute true (must stay that way).
select fn,
       to_regprocedure(fn) is not null as exists,
       has_function_privilege('anon', fn, 'execute') as anon_execute,
       has_function_privilege('authenticated', fn, 'execute') as authenticated_execute
from unnest(array[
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
]) as fn;

select fn,
       has_function_privilege('anon', fn, 'execute') as anon_execute_terminal_must_stay_true
from unnest(array[
    'public.verify_cashier_pin(uuid, text, text)',
    'public.get_terminal_catalog(uuid, text)',
    'public.record_offline_transaction(jsonb, text)'
]) as fn;
