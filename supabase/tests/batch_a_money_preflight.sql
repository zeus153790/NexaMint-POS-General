-- Preflight for 20261223000000_batch_a_returns_khaata_fixes.sql (read-only).
-- Run in the Supabase SQL editor BEFORE the migration. Expected:
--   * s4_constraints_not_valid = 3 (the broken nonnegative constraints;
--     0 with batch_a_already_applied = true if re-running)
--   * *_sign_violations = 0 for all three tables: existing rows, including
--     the legacy negative return chain, satisfy the sign-aware rules, so
--     VALIDATE will succeed with no data deletion. If any count is > 0,
--     stop and identify those rows first (queries in
--     docs/legacy-negative-money-constraints.md); do not delete them.
--   * every patch_* boolean = true: the live wrapper bodies contain the
--     exact snippets the migration patches. If any is false, the live body
--     has drifted from the repository and the migration will raise rather
--     than overwrite -- reconcile by hand first.
--   * khaata_balance_mismatches = 0.
select
  (select count(*) from pg_constraint
   where conname in (
     'transactions_money_nonnegative',
     'transaction_items_money_nonnegative',
     'payments_amount_nonnegative')
     and not convalidated) as s4_constraints_not_valid,
  to_regprocedure('app.post_return_credit_to_khaata(uuid,uuid)') is not null
    as batch_a_already_applied,
  (select count(*) from public.transactions
   where not (
     discount >= 0 and (
       (coalesce(metadata ->> 'source', '') = 'return'
         and subtotal <= 0 and tax <= 0 and total <= 0)
       or (coalesce(metadata ->> 'source', '') <> 'return'
         and subtotal >= 0 and tax >= 0 and total >= 0)
     ))) as transactions_sign_violations,
  (select count(*) from public.transaction_items
   where not (
     unit_price >= 0 and quantity <> 0 and (
       (quantity > 0 and line_total >= 0)
       or (quantity < 0 and line_total <= 0)
     ))) as transaction_items_sign_violations,
  (select count(*) from public.payments
   where not (
     (coalesce(metadata ->> 'source', '') = 'return' and amount <= 0)
     or (coalesce(metadata ->> 'source', '') <> 'return' and amount >= 0)
   )) as payments_sign_violations,
  position('- ''customerId'' - ''customerName'' - ''customerPhone''' in
    pg_get_functiondef('public.record_offline_transaction_open_order_base(jsonb,text)'::regprocedure)) > 0
    or position('- ''customerName'' - ''customerPhone''' in
    pg_get_functiondef('public.record_offline_transaction_open_order_base(jsonb,text)'::regprocedure)) > 0
    as patch_customer_id_pass_through,
  position('(''cash'', ''mmqr'', ''kbzpay'', ''wavepay'', ''aya_pay'', ''cb_pay'', ''bank_transfer'', ''split'')' in
    pg_get_functiondef('public.record_offline_transaction_customer_attribution_base(jsonb,text)'::regprocedure)) > 0
    or position('''credit'', ''split''' in
    pg_get_functiondef('public.record_offline_transaction_customer_attribution_base(jsonb,text)'::regprocedure)) > 0
    as patch_credit_tender_whitelist,
  position('(''cash'', ''mmqr'', ''kbzpay'', ''wavepay'', ''aya_pay'', ''cb_pay'', ''bank_transfer'')' in
    pg_get_functiondef('public.process_pos_return_customer_attribution_base(uuid,uuid,jsonb,text,text,text)'::regprocedure)) > 0
    or position('''bank_transfer'', ''credit''' in
    pg_get_functiondef('public.process_pos_return_customer_attribution_base(uuid,uuid,jsonb,text,text,text)'::regprocedure)) > 0
    as patch_credit_refund_whitelist,
  position('return return_result;' in
    pg_get_functiondef('public.process_pos_return(uuid,uuid,jsonb,text,text,text)'::regprocedure)) > 0
    as patch_return_khaata_posting,
  exists (
    select 1 from pg_trigger
    where tgname = 'apply_return_credit_to_khaata'
      and tgrelid = 'public.transaction_returns'::regclass
  ) as old_return_trigger_present,
  (select count(*) from public.customers customer_row
   where customer_row.credit_balance <> coalesce((
     select sum(ledger_row.amount) from public.customer_credit_ledger ledger_row
     where ledger_row.customer_id = customer_row.id), 0)
  ) as khaata_balance_mismatches;
