-- Batch A (2026-12-23 senior IT audit, money F1-F3): returns + khaata.
--
-- F1: returns are negative rows BY DESIGN (item quantity/line_total,
-- transaction subtotal/tax/total and the refund payment are all negative,
-- linked to the source sale via transaction_returns). The S4 constraints
-- (20261220130000) demanded nonnegative money; NOT VALID only exempts
-- pre-existing rows, so every new return insert violated them and rolled
-- back. Replace the three constraints with sign-aware ones: a sale row
-- (metadata source <> 'return') must be nonnegative, a return row must be
-- nonpositive, item quantity and line_total must agree in sign. The legacy
-- negative return chain satisfies the new expressions, so VALIDATE can
-- succeed with no data deletion or re-booking.
--
-- F2: khaata credit sales could never sync. The Myanmar-ops sale wrapper
-- whitelisted payment methods without 'credit', and the customer
-- attribution wrapper stripped customerId from the payload before the
-- khaata wrapper and the per-customer pricing in the sale base could read
-- it (so customer override prices also dead-lettered on totals mismatch).
-- Fix both: whitelist 'credit', and pass the VERIFIED customerId through
-- (name/phone are still stripped; the id is checked against the store in
-- the attribution wrapper before it travels further).
--
-- F3: return-to-khaata was doubly broken. The refund-method whitelist
-- excluded 'credit', and the ledger trigger fired on transaction_returns
-- INSERT, when the return transaction total was still 0, so the balance
-- never reduced. Fix: whitelist 'credit' (delegated to the audited core
-- as 'cash', restored to 'credit' on the return/payment rows by the same
-- wrapper, so expected cash is unaffected), drop the insert trigger, and
-- post the ledger entry from the outer return wrapper AFTER totals are
-- final, via app.post_return_credit_to_khaata. Posting is idempotent via
-- the existing unique index on (transaction_id) where
-- entry_type = 'return_credit'; the balance only moves when the ledger
-- row is actually inserted. A credit refund larger than the current
-- balance (customer already repaid, then returned) drives the balance
-- negative on purpose: negative khaata means the shop owes the customer,
-- and the next credit sale nets against it. Clamping to zero would
-- silently destroy money owed to the customer.
--
-- Wrapper bodies are patched in place from pg_get_functiondef with exact
-- snippet guards: if the live body does not contain the expected snippet
-- (drift), the migration raises instead of overwriting. Re-running is a
-- no-op: already-patched snippets are detected and skipped.
-- Frontend order: safe either way. The shipped frontend already sends
-- 'credit' tenders/refunds; before this migration they error clearly,
-- after it they work. No data is deleted or rewritten by this migration.

-- ---------------------------------------------------------- F1 constraints
alter table public.transactions
  drop constraint if exists transactions_money_nonnegative;
alter table public.transaction_items
  drop constraint if exists transaction_items_money_nonnegative;
alter table public.payments
  drop constraint if exists payments_amount_nonnegative;

do $$
declare
  spec record;
begin
  for spec in
    select * from (values
      ('transactions', 'transactions_money_sign_aware',
       'discount >= 0 and ('
       || '(coalesce(metadata ->> ''source'', '''') = ''return'''
       || ' and subtotal <= 0 and tax <= 0 and total <= 0)'
       || ' or (coalesce(metadata ->> ''source'', '''') <> ''return'''
       || ' and subtotal >= 0 and tax >= 0 and total >= 0))'),
      ('transaction_items', 'transaction_items_money_sign_aware',
       'unit_price >= 0 and quantity <> 0 and ('
       || '(quantity > 0 and line_total >= 0)'
       || ' or (quantity < 0 and line_total <= 0))'),
      ('payments', 'payments_amount_sign_aware',
       '(coalesce(metadata ->> ''source'', '''') = ''return'' and amount <= 0)'
       || ' or (coalesce(metadata ->> ''source'', '''') <> ''return'' and amount >= 0)')
    ) as t(table_name, constraint_name, check_expr)
  loop
    if not exists (
      select 1 from pg_constraint
      where conname = spec.constraint_name
        and conrelid = ('public.' || spec.table_name)::regclass
    ) then
      execute format(
        'alter table public.%I add constraint %I check (%s) not valid',
        spec.table_name, spec.constraint_name, spec.check_expr
      );
    end if;
    begin
      execute format(
        'alter table public.%I validate constraint %I',
        spec.table_name, spec.constraint_name
      );
    exception when others then
      -- New writes are still guarded sign-aware; only some pre-existing
      -- row shape we did not predict is exempt. Report, do not abort the
      -- rest of Batch A, and do NOT delete the rows: identify them with
      -- supabase/tests/batch_a_money_preflight.sql and decide with the
      -- owner (see docs/legacy-negative-money-constraints.md).
      raise notice 'Batch A: constraint % on public.% left NOT VALID: %',
        spec.constraint_name, spec.table_name, sqlerrm;
    end;
  end loop;
end;
$$;

-- ------------------------------------------- F2a verified customerId passes
do $$
declare
  function_body text;
  old_snippet constant text := '- ''customerId'' - ''customerName'' - ''customerPhone''';
  new_snippet constant text := '- ''customerName'' - ''customerPhone''';
begin
  if to_regprocedure('public.record_offline_transaction_open_order_base(jsonb,text)') is null then
    raise exception 'Batch A aborted: record_offline_transaction_open_order_base missing. Apply earlier migrations first.';
  end if;
  select pg_get_functiondef('public.record_offline_transaction_open_order_base(jsonb,text)'::regprocedure)
    into function_body;
  if position(old_snippet in function_body) > 0 then
    -- customerId stays in the payload: it was verified against this store
    -- above in the same function, and the khaata wrapper + customer
    -- override pricing downstream need it. Name/phone stay stripped.
    execute replace(function_body, old_snippet, new_snippet);
  elsif position('sanitized_payload jsonb := coalesce(transaction_payload, ''{}''::jsonb) - ''customerName''' in function_body) = 0 then
    raise exception 'Batch A aborted: live customer-attribution wrapper body does not match the repository definition (drift). Reconcile by hand instead of overwriting.';
  end if;
end;
$$;

-- ------------------------------------------------- F2b credit tender allowed
do $$
declare
  function_body text;
  old_whitelist constant text :=
    '(''cash'', ''mmqr'', ''kbzpay'', ''wavepay'', ''aya_pay'', ''cb_pay'', ''bank_transfer'', ''split'')';
  new_whitelist constant text :=
    '(''cash'', ''mmqr'', ''kbzpay'', ''wavepay'', ''aya_pay'', ''cb_pay'', ''bank_transfer'', ''credit'', ''split'')';
  old_account_guard constant text := 'if normalized_method in (''cash'', ''split'') then';
  new_account_guard constant text := 'if normalized_method in (''cash'', ''split'', ''credit'') then';
begin
  if to_regprocedure('public.record_offline_transaction_customer_attribution_base(jsonb,text)') is null then
    raise exception 'Batch A aborted: record_offline_transaction_customer_attribution_base missing. Apply earlier migrations first.';
  end if;
  select pg_get_functiondef('public.record_offline_transaction_customer_attribution_base(jsonb,text)'::regprocedure)
    into function_body;
  if position(old_whitelist in function_body) > 0 then
    function_body := replace(function_body, old_whitelist, new_whitelist);
    if position(old_account_guard in function_body) = 0 then
      raise exception 'Batch A aborted: live Myanmar-ops sale wrapper account guard not found (drift). Reconcile by hand instead of overwriting.';
    end if;
    function_body := replace(function_body, old_account_guard, new_account_guard);
    function_body := replace(
      function_body,
      'Cash and split payments cannot use a wallet payment account',
      'Cash, split and credit payments cannot use a wallet payment account'
    );
    execute function_body;
  elsif position(new_whitelist in function_body) = 0 then
    raise exception 'Batch A aborted: live Myanmar-ops sale wrapper body does not match the repository definition (drift). Reconcile by hand instead of overwriting.';
  end if;
end;
$$;

-- ---------------------------------------------- F3a credit refund allowed
do $$
declare
  function_body text;
  old_whitelist constant text :=
    '(''cash'', ''mmqr'', ''kbzpay'', ''wavepay'', ''aya_pay'', ''cb_pay'', ''bank_transfer'')';
  new_whitelist constant text :=
    '(''cash'', ''mmqr'', ''kbzpay'', ''wavepay'', ''aya_pay'', ''cb_pay'', ''bank_transfer'', ''credit'')';
  old_delegate constant text :=
    'when normalized_method in (''mmqr'', ''aya_pay'', ''cb_pay'') then ''kbzpay''';
  new_delegate constant text :=
    'when normalized_method in (''mmqr'', ''aya_pay'', ''cb_pay'') then ''kbzpay'''
    || E'\n    when normalized_method = ''credit'' then ''cash''';
  old_account_lookup constant text := 'if normalized_method <> ''cash'' then';
  new_account_lookup constant text := 'if normalized_method not in (''cash'', ''credit'') then';
begin
  if to_regprocedure('public.process_pos_return_customer_attribution_base(uuid,uuid,jsonb,text,text,text)') is null then
    raise exception 'Batch A aborted: process_pos_return_customer_attribution_base missing. Apply earlier migrations first.';
  end if;
  select pg_get_functiondef('public.process_pos_return_customer_attribution_base(uuid,uuid,jsonb,text,text,text)'::regprocedure)
    into function_body;
  if position(old_whitelist in function_body) > 0 then
    function_body := replace(function_body, old_whitelist, new_whitelist);
    if position(old_delegate in function_body) = 0
       or position(old_account_lookup in function_body) = 0 then
      raise exception 'Batch A aborted: live Myanmar return wrapper delegate/account snippets not found (drift). Reconcile by hand instead of overwriting.';
    end if;
    -- The audited return core predates khaata and accepts cash/kbzpay/
    -- wavepay/bank_transfer only. Delegate credit as cash (no wallet
    -- account, no expected-cash effect once restored below), then the
    -- wrapper restores refund_method/method to 'credit' on both rows.
    function_body := replace(function_body, old_delegate, new_delegate);
    function_body := replace(function_body, old_account_lookup, new_account_lookup);
    execute function_body;
  elsif position(new_whitelist in function_body) = 0 then
    raise exception 'Batch A aborted: live Myanmar return wrapper body does not match the repository definition (drift). Reconcile by hand instead of overwriting.';
  end if;
end;
$$;

-- --------------------------------- F3b ledger posting after totals are final
create or replace function app.post_return_credit_to_khaata(
  target_store_id uuid,
  target_return_transaction_id uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  return_row public.transaction_returns%rowtype;
  return_total numeric;
  return_branch_id uuid;
  original_customer_id uuid;
  refund_amount numeric;
  customer_row public.customers%rowtype;
begin
  select * into return_row
  from public.transaction_returns candidate
  where candidate.store_id = target_store_id
    and candidate.return_transaction_id = target_return_transaction_id;
  if return_row.id is null or return_row.refund_method <> 'credit' then
    return;
  end if;

  select transaction_row.total, transaction_row.branch_id
  into return_total, return_branch_id
  from public.transactions transaction_row
  where transaction_row.id = target_return_transaction_id
    and transaction_row.store_id = target_store_id;
  refund_amount := abs(coalesce(return_total, 0));
  if refund_amount <= 0 then
    -- Free-item return: nothing was owed, nothing to post. (The ledger
    -- also forbids zero amounts.)
    return;
  end if;

  select transaction_row.customer_id into original_customer_id
  from public.transactions transaction_row
  where transaction_row.id = return_row.original_transaction_id
    and transaction_row.store_id = target_store_id;
  if original_customer_id is null then
    raise exception 'Credit refund needs the original sale customer';
  end if;

  select * into customer_row
  from public.customers row_lock
  where row_lock.id = original_customer_id
    and row_lock.store_id = target_store_id
  for update;
  if customer_row.id is null then
    raise exception 'Credit refund customer was not found in this shop';
  end if;

  insert into public.customer_credit_ledger (
    store_id, branch_id, customer_id, transaction_id, member_id,
    entry_type, amount, balance_after, method, reference
  ) values (
    target_store_id, return_branch_id, original_customer_id,
    target_return_transaction_id, return_row.member_id,
    'return_credit', -refund_amount,
    customer_row.credit_balance - refund_amount, 'credit', return_row.reason
  )
  on conflict (transaction_id) where entry_type = 'return_credit' do nothing;
  if found then
    update public.customers row_update
    set credit_balance = customer_row.credit_balance - refund_amount,
        updated_at = now()
    where row_update.id = original_customer_id;
  end if;
end;
$$;

revoke all on function app.post_return_credit_to_khaata(uuid, uuid)
  from public, anon, authenticated;

-- Outer return wrapper posts to khaata once the whole chain (core ->
-- tax/rounding correction -> method restore -> customer attribution) has
-- produced final totals. Idempotent replay returns earlier in that
-- function and never reaches this call; the ledger unique index is the
-- backstop.
do $$
declare
  function_body text;
  old_tail constant text := 'return return_result;';
  new_tail constant text :=
    'if lower(btrim(coalesce(refund_method, ''''))) = ''credit'' then'
    || E'\n    perform app.post_return_credit_to_khaata(target_store_id, return_transaction_id);'
    || E'\n  end if;'
    || E'\n\n  return return_result;';
begin
  if to_regprocedure('public.process_pos_return(uuid,uuid,jsonb,text,text,text)') is null then
    raise exception 'Batch A aborted: process_pos_return missing. Apply earlier migrations first.';
  end if;
  select pg_get_functiondef('public.process_pos_return(uuid,uuid,jsonb,text,text,text)'::regprocedure)
    into function_body;
  if position('post_return_credit_to_khaata' in function_body) > 0 then
    return;
  end if;
  if position(old_tail in function_body) = 0 then
    raise exception 'Batch A aborted: live process_pos_return body does not match the repository definition (drift). Reconcile by hand instead of overwriting.';
  end if;
  execute replace(function_body, old_tail, new_tail);
end;
$$;

-- The insert-time trigger read a still-zero return total and silently
-- posted nothing; posting now happens explicitly above. Remove it so a
-- future direct insert cannot double-post against the wrapper path.
drop trigger if exists apply_return_credit_to_khaata on public.transaction_returns;
drop function if exists app.apply_return_credit_to_khaata();
