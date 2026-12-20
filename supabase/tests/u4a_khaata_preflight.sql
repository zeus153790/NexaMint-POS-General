-- Preflight for 20261220180000_u4a_khaata_payables.sql (read-only).
-- Apply U4a AFTER U1, U2, U3: u1_applied, u2_applied, u3_applied all true.
select
  to_regprocedure('public.set_product_active(uuid, uuid, boolean)') is not null as u1_applied,
  to_regprocedure('public.approve_terminal_discount(uuid, text, text, numeric)') is not null as u2_applied,
  to_regprocedure('public.receive_stock_batch(uuid, uuid, uuid, text, text, jsonb)') is not null as u3_applied,
  to_regclass('public.customers') is not null as has_customers,
  to_regclass('public.suppliers') is not null as has_suppliers,
  to_regprocedure('public.record_supplier_payable(uuid, uuid, numeric, numeric, text, date, text, text, uuid)') is not null as u4a_already_applied;
