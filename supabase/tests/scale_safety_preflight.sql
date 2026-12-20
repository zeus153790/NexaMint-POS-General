-- Pre-flight for 20261220130000_scale_safety_nets.sql (Batch S4).
-- Read-only. Run in the Supabase SQL editor BEFORE applying.
--
-- 1. Constraint violation counts. Any count > 0 means that constraint
--    will be left NOT VALID by the migration (new writes still guarded).
--    Clean those rows first if you want full validation, or clean after
--    and run the VALIDATE statements the migration NOTICE prints.
select 'products.stock < 0' as check_name, count(*) as violating_rows
  from public.products where stock < 0
union all
select 'products.low_stock_threshold < 0', count(*)
  from public.products where low_stock_threshold < 0
union all
select 'product_variants.stock < 0', count(*)
  from public.product_variants where stock < 0
union all
select 'stock_items.quantity < 0', count(*)
  from public.stock_items where quantity < 0
union all
select 'inventory_movements.quantity_after < 0', count(*)
  from public.inventory_movements where quantity_after < 0
union all
select 'transactions money < 0', count(*)
  from public.transactions
  where subtotal < 0 or discount < 0 or tax < 0 or total < 0
union all
select 'transaction_items money/qty invalid', count(*)
  from public.transaction_items
  where unit_price < 0 or quantity <= 0 or line_total < 0
union all
select 'payments.amount < 0', count(*)
  from public.payments where amount < 0
union all
select 'variant derived price < 0 (trigger will block edits until fixed)', count(*)
  from public.product_variants variant_row
  join public.products product_row on product_row.id = variant_row.product_id
  where product_row.price + variant_row.price_delta < 0;

-- 2. Anchors: objects the migration wraps/recreates must exist.
--    Expect every value true.
select
  to_regprocedure('public.save_cashier_profile(uuid,uuid,text,text,text,boolean,uuid[])') is not null
    as save_cashier_profile_exists,
  to_regprocedure('public.list_cashier_terminal_devices(uuid)') is not null
    as list_devices_exists,
  to_regprocedure('public.get_owner_catalog(uuid,uuid)') is not null
    as owner_catalog_exists,
  to_regprocedure('public.get_terminal_catalog(uuid,text)') is not null
    as terminal_catalog_exists,
  to_regprocedure('app.cashier_terminal_identity(uuid,text)') is not null
    as terminal_identity_exists,
  to_regprocedure('app.store_has_module(uuid,text)') is not null
    as store_has_module_exists;

-- 3. Not already applied. Expect all false before; all true after.
select
  to_regprocedure('public.count_open_orders(uuid,uuid,text)') is not null
    as count_open_orders_exists,
  to_regprocedure('app.is_weak_pin(text)') is not null as is_weak_pin_exists,
  to_regprocedure('public.save_cashier_profile_s4_base(uuid,uuid,text,text,text,boolean,uuid[])') is not null
    as s4_wrapper_base_exists,
  to_regprocedure('public.unlock_cashier_terminal_pin_lock(uuid,uuid)') is not null
    as owner_unlock_exists;

-- 4. Catalog size per shop (paging matters past 1,000 active products).
select store_id, count(*) as active_products
from public.products
where is_active = true
group by store_id
order by active_products desc
limit 10;
