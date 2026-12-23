-- Rollback for 20261223000000_batch_a_returns_khaata_fixes.sql.
--
-- WARNING: this restores the BROKEN pre-Batch-A behaviour on purpose, for
-- emergency use only if the migration itself causes a worse problem:
-- returns fail again (nonnegative constraints), khaata credit sales are
-- rejected again, and return-to-khaata stops reducing balances. Prefer
-- fixing forward. No data is deleted: return/khaata rows created while
-- Batch A was live stay, and the restored constraints are NOT VALID so
-- they do not block reading or unrelated updates of those rows (they do
-- block NEW negative return rows, which is the old bug).
--
-- Order mirrors the migration in reverse so no intermediate state calls a
-- missing function.

-- Outer return wrapper: stop posting to khaata.
do $$
declare
  function_body text;
  new_tail constant text :=
    'if lower(btrim(coalesce(refund_method, ''''))) = ''credit'' then'
    || E'\n    perform app.post_return_credit_to_khaata(target_store_id, return_transaction_id);'
    || E'\n  end if;'
    || E'\n\n  return return_result;';
begin
  select pg_get_functiondef('public.process_pos_return(uuid,uuid,jsonb,text,text,text)'::regprocedure)
    into function_body;
  if position(new_tail in function_body) > 0 then
    execute replace(function_body, new_tail, 'return return_result;');
  end if;
end;
$$;

drop function if exists app.post_return_credit_to_khaata(uuid, uuid);

-- Restore the original (broken-timing) insert trigger from U4a verbatim.
create or replace function app.apply_return_credit_to_khaata()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  original_customer_id uuid;
  refund_amount numeric;
  customer_row public.customers%rowtype;
begin
  if new.refund_method <> 'credit' then
    return new;
  end if;
  select transaction_row.customer_id into original_customer_id
  from public.transactions transaction_row
  where transaction_row.id = new.original_transaction_id
    and transaction_row.store_id = new.store_id;
  if original_customer_id is null then
    raise exception 'Credit refund needs the original sale customer';
  end if;
  select abs(transaction_row.total) into refund_amount
  from public.transactions transaction_row
  where transaction_row.id = new.return_transaction_id
    and transaction_row.store_id = new.store_id;
  select * into customer_row
  from public.customers row_lock
  where row_lock.id = original_customer_id
    and row_lock.store_id = new.store_id
  for update;
  if customer_row.id is null or coalesce(refund_amount, 0) <= 0 then
    return new;
  end if;
  insert into public.customer_credit_ledger (
    store_id, customer_id, transaction_id, member_id,
    entry_type, amount, balance_after, method, reference
  ) values (
    new.store_id, original_customer_id, new.return_transaction_id, new.member_id,
    'return_credit', -refund_amount,
    customer_row.credit_balance - refund_amount, 'credit', new.reason
  )
  on conflict (transaction_id) where entry_type = 'return_credit' do nothing;
  if found then
    update public.customers row_update
    set credit_balance = customer_row.credit_balance - refund_amount,
        updated_at = now()
    where row_update.id = original_customer_id;
  end if;
  return new;
end;
$$;
drop trigger if exists apply_return_credit_to_khaata on public.transaction_returns;
create trigger apply_return_credit_to_khaata
after insert on public.transaction_returns
for each row execute function app.apply_return_credit_to_khaata();

-- Return wrapper: un-whitelist credit.
do $$
declare
  function_body text;
begin
  select pg_get_functiondef('public.process_pos_return_customer_attribution_base(uuid,uuid,jsonb,text,text,text)'::regprocedure)
    into function_body;
  function_body := replace(function_body,
    '(''cash'', ''mmqr'', ''kbzpay'', ''wavepay'', ''aya_pay'', ''cb_pay'', ''bank_transfer'', ''credit'')',
    '(''cash'', ''mmqr'', ''kbzpay'', ''wavepay'', ''aya_pay'', ''cb_pay'', ''bank_transfer'')');
  function_body := replace(function_body,
    'when normalized_method in (''mmqr'', ''aya_pay'', ''cb_pay'') then ''kbzpay'''
      || E'\n    when normalized_method = ''credit'' then ''cash''',
    'when normalized_method in (''mmqr'', ''aya_pay'', ''cb_pay'') then ''kbzpay''');
  function_body := replace(function_body,
    'if normalized_method not in (''cash'', ''credit'') then',
    'if normalized_method <> ''cash'' then');
  execute function_body;
end;
$$;

-- Sale wrapper: un-whitelist credit.
do $$
declare
  function_body text;
begin
  select pg_get_functiondef('public.record_offline_transaction_customer_attribution_base(jsonb,text)'::regprocedure)
    into function_body;
  function_body := replace(function_body,
    '(''cash'', ''mmqr'', ''kbzpay'', ''wavepay'', ''aya_pay'', ''cb_pay'', ''bank_transfer'', ''credit'', ''split'')',
    '(''cash'', ''mmqr'', ''kbzpay'', ''wavepay'', ''aya_pay'', ''cb_pay'', ''bank_transfer'', ''split'')');
  function_body := replace(function_body,
    'if normalized_method in (''cash'', ''split'', ''credit'') then',
    'if normalized_method in (''cash'', ''split'') then');
  function_body := replace(function_body,
    'Cash, split and credit payments cannot use a wallet payment account',
    'Cash and split payments cannot use a wallet payment account');
  execute function_body;
end;
$$;

-- Customer attribution: strip customerId again.
do $$
declare
  function_body text;
begin
  select pg_get_functiondef('public.record_offline_transaction_open_order_base(jsonb,text)'::regprocedure)
    into function_body;
  execute replace(function_body,
    '- ''customerName'' - ''customerPhone''',
    '- ''customerId'' - ''customerName'' - ''customerPhone''');
end;
$$;

-- Constraints: back to S4 nonnegative, NOT VALID (legacy + Batch-A-era
-- return rows are exempt; new returns break again, as before).
alter table public.transactions drop constraint if exists transactions_money_sign_aware;
alter table public.transaction_items drop constraint if exists transaction_items_money_sign_aware;
alter table public.payments drop constraint if exists payments_amount_sign_aware;
alter table public.transactions add constraint transactions_money_nonnegative
  check (subtotal >= 0 and discount >= 0 and tax >= 0 and total >= 0) not valid;
alter table public.transaction_items add constraint transaction_items_money_nonnegative
  check (unit_price >= 0 and quantity > 0 and line_total >= 0) not valid;
alter table public.payments add constraint payments_amount_nonnegative
  check (amount >= 0) not valid;
