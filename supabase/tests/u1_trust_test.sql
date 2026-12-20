-- Acceptance test for 20261220150000_u1_trust_quick_wins.sql.
-- Raises on any failure; prints ALL PASSED on success. Read-only.
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.get_unified_expense_totals(uuid, date, date, uuid)',
    'public.set_product_active(uuid, uuid, boolean)',
    'public.list_retired_products(uuid, uuid)',
    'public.record_terminal_cash_in(uuid, text, numeric, text, text, text)',
    'public.list_terminal_cash_ins(uuid, text)',
    'public.update_platform_client_modules(uuid, text[])'
  ] loop
    if to_regprocedure(fn) is null then
      raise exception 'U1 RPC missing: %', fn;
    end if;
  end loop;

  -- Owner/super-admin RPCs must not be anon-executable.
  foreach fn in array array[
    'public.get_unified_expense_totals(uuid, date, date, uuid)',
    'public.set_product_active(uuid, uuid, boolean)',
    'public.list_retired_products(uuid, uuid)',
    'public.update_platform_client_modules(uuid, text[])'
  ] loop
    if has_function_privilege('anon', fn, 'execute') then
      raise exception 'anon can execute owner RPC: %', fn;
    end if;
    if not has_function_privilege('authenticated', fn, 'execute') then
      raise exception 'authenticated lost execute on: %', fn;
    end if;
  end loop;

  -- Cash-in terminal RPCs use manager token auth, like drawer payouts.
  foreach fn in array array[
    'public.record_terminal_cash_in(uuid, text, numeric, text, text, text)',
    'public.list_terminal_cash_ins(uuid, text)'
  ] loop
    if not has_function_privilege('anon', fn, 'execute') then
      raise exception 'terminal RPC lost anon execute: %', fn;
    end if;
  end loop;

  if to_regclass('public.cash_drawer_events') is null then
    raise exception 'cash_drawer_events table missing';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.cash_drawer_events'::regclass) then
    raise exception 'cash_drawer_events RLS is not enabled';
  end if;
  if pg_get_functiondef('app.cash_shift_expected_cash(uuid)'::regprocedure) not like '%cash_drawer_events%' then
    raise exception 'expected cash does not include cash-ins';
  end if;

  raise notice 'ALL PASSED';
end $$;
