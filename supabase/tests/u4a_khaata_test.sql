-- Acceptance test for 20261220180000_u4a_khaata_payables.sql.
-- Raises on any failure; prints ALL PASSED on success. Read-only.
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.set_customer_credit(uuid,uuid,boolean,numeric)',
    'public.list_khaata_balances(uuid)',
    'public.list_customer_credit_statement(uuid,uuid,integer)',
    'public.record_customer_repayment(uuid,uuid,numeric,text,text,text,uuid)',
    'public.record_supplier_payable(uuid,uuid,numeric,numeric,text,date,text,text,uuid)',
    'public.record_supplier_payment(uuid,uuid,numeric,text,text,text,uuid)',
    'public.list_supplier_payable_balances(uuid)',
    'public.list_supplier_payable_statement(uuid,uuid,integer)'
  ] loop
    if to_regprocedure(fn) is null then
      raise exception 'U4a RPC % missing', fn;
    end if;
    if has_function_privilege('anon', fn, 'execute') then
      raise exception 'anon can execute U4a owner RPC %', fn;
    end if;
    if not has_function_privilege('authenticated', fn, 'execute') then
      raise exception 'authenticated cannot execute U4a RPC %', fn;
    end if;
  end loop;
  if to_regprocedure('public.record_terminal_customer_repayment(uuid,text,uuid,numeric,text,text,uuid)') is null then
    raise exception 'terminal repayment RPC missing';
  end if;
  if to_regclass('public.customer_credit_ledger') is null
     or to_regclass('public.supplier_payable_ledger') is null then
    raise exception 'U4a ledger tables missing';
  end if;
  if pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
       not like '%Credit limit exceeded%' then
    raise exception 'sale wrapper does not enforce the khaata limit';
  end if;
  if pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
       not like '%Expired stock cannot be sold%' then
    raise exception 'sale wrapper lost the U3 expiry guard';
  end if;
  if exists (
    select 1 from public.customers customer_row
    where customer_row.credit_balance <> coalesce((
      select sum(ledger_row.amount) from public.customer_credit_ledger ledger_row
      where ledger_row.customer_id = customer_row.id), 0)
  ) then
    raise exception 'a khaata balance disagrees with its ledger';
  end if;
  if exists (
    select 1 from public.suppliers supplier_row
    where supplier_row.payable_balance <> coalesce((
      select sum(ledger_row.amount) from public.supplier_payable_ledger ledger_row
      where ledger_row.supplier_id = supplier_row.id), 0)
  ) then
    raise exception 'a payable balance disagrees with its ledger';
  end if;
  raise notice 'ALL PASSED';
end $$;
