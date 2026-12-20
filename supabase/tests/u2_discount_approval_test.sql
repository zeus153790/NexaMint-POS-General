-- Acceptance test for 20261220160000_u2_discount_approval.sql.
-- Raises on any failure; prints ALL PASSED on success. Read-only.
do $$
begin
  if to_regprocedure('public.approve_terminal_discount(uuid, text, text, numeric)') is null then
    raise exception 'approve_terminal_discount RPC missing';
  end if;
  -- Terminal-token RPC: anon execute is required (cashier session token
  -- is the credential, checked inside), like other terminal RPCs.
  if not has_function_privilege('anon', 'public.approve_terminal_discount(uuid, text, text, numeric)', 'execute') then
    raise exception 'terminal approval RPC lost anon execute';
  end if;
  if to_regclass('public.discount_approvals') is null then
    raise exception 'discount_approvals table missing';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.discount_approvals'::regclass) then
    raise exception 'discount_approvals RLS is not enabled';
  end if;
  if exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'discount_approvals'
  ) then
    raise exception 'discount_approvals must have no direct policies (RPC-only)';
  end if;
  if pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb, text)'::regprocedure)
       not like '%discount_approvals%' then
    raise exception 'sale wrapper does not consume discount approvals';
  end if;
  if pg_get_functiondef('public.approve_terminal_discount(uuid, text, text, numeric)'::regprocedure)
       like '%cashier_terminal_sessions%' then
    raise exception 'approval RPC must not mint/revoke terminal sessions';
  end if;
  raise notice 'ALL PASSED';
end $$;
