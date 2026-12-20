-- Rollback for 20261220180000_u4a_khaata_payables.sql.
-- WARNING: drops both ledgers and all khaata/payable balances. Export
-- customer_credit_ledger and supplier_payable_ledger first. Credit sales
-- already recorded stay in transactions/payments; the payments constraint
-- is only restored without 'credit' when no credit payments exist.
-- After this, re-run the U3 migration (20261220170000) to restore the
-- sale wrapper and catalogs, and re-run 20261009000000 / 20261006000000
-- list functions if the customer/supplier lists error.
drop trigger if exists apply_return_credit_to_khaata on public.transaction_returns;
drop function if exists app.apply_return_credit_to_khaata();
drop function if exists public.record_terminal_customer_repayment(uuid, text, uuid, numeric, text, text, uuid);
drop function if exists public.record_customer_repayment(uuid, uuid, numeric, text, text, text, uuid);
drop function if exists app.post_customer_repayment(uuid, uuid, numeric, text, text, text, uuid, uuid, uuid, uuid);
drop function if exists public.list_customer_credit_statement(uuid, uuid, integer);
drop function if exists public.list_khaata_balances(uuid);
drop function if exists public.set_customer_credit(uuid, uuid, boolean, numeric);
drop function if exists public.list_supplier_payable_statement(uuid, uuid, integer);
drop function if exists public.list_supplier_payable_balances(uuid);
drop function if exists public.record_supplier_payment(uuid, uuid, numeric, text, text, text, uuid);
drop function if exists public.record_supplier_payable(uuid, uuid, numeric, numeric, text, date, text, text, uuid);
drop table if exists public.customer_credit_ledger;
drop table if exists public.supplier_payable_ledger;
alter table public.customers
  drop column if exists credit_enabled,
  drop column if exists credit_limit,
  drop column if exists credit_balance;
alter table public.suppliers drop column if exists payable_balance;
