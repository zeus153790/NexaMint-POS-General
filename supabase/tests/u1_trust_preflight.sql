-- Preflight for 20261220150000_u1_trust_quick_wins.sql (read-only).
-- Run before applying: shows legacy vs accrual expense presence and
-- confirms prerequisite tables/functions exist. Changes nothing.
select
  (select count(*) from public.operating_expenses where status = 'active') as legacy_active_expenses,
  (select count(*) from public.expenses where payment_status <> 'voided') as accrual_expenses,
  (select count(*) from public.products where is_active = false) as already_retired_products,
  to_regprocedure('app.can_manage_store_staff(uuid)') is not null as has_can_manage,
  to_regprocedure('app.cash_shift_expected_cash(uuid)') is not null as has_expected_cash,
  to_regprocedure('app.is_platform_admin()') is not null as has_platform_admin_check,
  to_regclass('public.cash_drawer_events') is not null as cash_drawer_events_exists;
