-- Acceptance test for 20261224000000_security_hardening.sql.
-- Run in the Supabase SQL editor AFTER the migration. Read-only: raises
-- on any failure, prints ALL PASSED on success (SQL editor may show
-- only "Success" instead of the notice).
do $$
declare
  fn text;
begin
  -- H3: return cores not executable by any client role.
  foreach fn in array array[
    'public.process_pos_return_base(uuid,uuid,jsonb,text,text,text)',
    'public.get_returnable_transaction_base(uuid,text,text)'
  ] loop
    if to_regprocedure(fn) is not null then
      if has_function_privilege('anon', fn, 'execute')
        or has_function_privilege('authenticated', fn, 'execute') then
        raise exception 'client role can still execute %', fn;
      end if;
    end if;
  end loop;

  -- H2: quick-add no longer raises on a wrong manager PIN.
  if position('raise exception ''Manager PIN was not accepted for quick-add'';' in
       pg_get_functiondef('public.create_terminal_quick_product(uuid,text,text,jsonb)'::regprocedure)) > 0 then
    raise exception 'quick-add still raises on wrong PIN (lockout rollback)';
  end if;
  if position('Security hardening H2' in
       pg_get_functiondef('public.create_terminal_quick_product(uuid,text,text,jsonb)'::regprocedure)) = 0 then
    raise exception 'quick-add H2 marker missing';
  end if;

  -- H1: queued variance window ends 15 minutes ago, not in the future.
  if position('Security hardening H1' in
       pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)) = 0 then
    raise exception 'queued-snapshot H1 patch missing';
  end if;

  -- M1: approval banking cap present in the sale wrapper.
  if position('Security hardening M1' in
       pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)) = 0 then
    raise exception 'approval M1 patch missing';
  end if;

  -- M2: manager PIN verify locks the device row.
  if position('for update' in
       pg_get_functiondef('app.verify_manager_pin(uuid,uuid,uuid,text)'::regprocedure)) = 0 then
    raise exception 'verify_manager_pin row lock missing';
  end if;

  -- M3: lock RPC exists and is anon-executable (terminal-token gated).
  if to_regprocedure('public.lock_terminal_session(uuid,text)') is null then
    raise exception 'lock_terminal_session missing';
  end if;
  if not has_function_privilege('anon', 'public.lock_terminal_session(uuid,text)', 'execute') then
    raise exception 'anon cannot execute lock_terminal_session';
  end if;

  -- L1: payment-account audit trigger present.
  if not exists (
    select 1 from pg_trigger
    where tgname = 'audit_store_payment_account_change'
      and tgrelid = 'public.store_payment_accounts'::regclass
      and not tgisinternal
  ) then
    raise exception 'payment-account audit trigger missing';
  end if;

  -- L2: anon table residue gone except shop_presets; no-policy tables
  -- carry no direct client grants.
  if has_table_privilege('anon', 'public.transactions', 'select')
    or has_table_privilege('anon', 'public.products', 'select')
    or has_table_privilege('anon', 'public.store_members', 'select') then
    raise exception 'anon still holds core table grants';
  end if;
  if not has_table_privilege('anon', 'public.shop_presets', 'select') then
    raise exception 'anon lost the intentional shop_presets read';
  end if;
  if to_regclass('public.discount_approvals') is not null
    and has_table_privilege('authenticated', 'public.discount_approvals', 'select') then
    raise exception 'authenticated still holds discount_approvals grants';
  end if;

  raise notice 'ALL PASSED';
end $$;
