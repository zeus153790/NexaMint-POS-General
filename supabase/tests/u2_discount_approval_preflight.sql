-- Preflight for 20261220160000_u2_discount_approval.sql (read-only).
-- Confirms prerequisites exist and shows whether the approval table/RPC
-- are already present. Changes nothing.
select
  to_regprocedure('app.cashier_terminal_identity(uuid, text)') is not null as has_terminal_identity,
  to_regprocedure('app.log_pos_audit(uuid, uuid, text, text, uuid, text, jsonb, jsonb)') is not null as has_audit_log,
  to_regprocedure('public.record_offline_transaction_branch_unscoped(jsonb, text)') is not null as has_sale_wrapper,
  to_regclass('public.discount_approvals') is not null as discount_approvals_exists,
  to_regprocedure('public.approve_terminal_discount(uuid, text, text, numeric)') is not null as approve_rpc_exists,
  (select count(*) from public.store_members where role = 'manager' and is_active = true) as active_managers;
