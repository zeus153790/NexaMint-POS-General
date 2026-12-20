-- Preflight for 20261220170000_u3_owner_daily_ops.sql (read-only).
-- U3 must be applied AFTER U1 (20261220150000) and U2 (20261220160000):
-- u1_applied and u2_applied must both be true before applying U3.
select
  to_regprocedure('public.set_product_active(uuid, uuid, boolean)') is not null as u1_applied,
  to_regprocedure('public.approve_terminal_discount(uuid, text, text, numeric)') is not null as u2_applied,
  to_regclass('public.stock_items') is not null as has_stock_items,
  to_regprocedure('public.receive_stock_with_supplier(uuid, uuid, uuid, numeric, numeric, text, text, uuid, uuid)') is not null as has_supplier_receipt,
  to_regprocedure('app.log_pos_audit(uuid, uuid, text, text, uuid, text, jsonb, jsonb)') is not null as has_audit_log,
  to_regprocedure('public.receive_stock_batch(uuid, uuid, uuid, text, text, jsonb)') is not null as u3_already_applied,
  (select count(*) from public.stock_items where quantity > 0) as existing_lots;
