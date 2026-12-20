-- U4b rollback. EXPORT platform_invoices, customer_product_prices and
-- branch_variant_inventory first; this drops them. Wholesale/pack fields
-- and billing columns are dropped. Afterwards RE-RUN the U4a migration
-- (restores wrapper/catalogs/customer lists) and the S1 sale-base
-- definition in 20261220100000, or sales keep U4b pricing logic without
-- its tables. Module constraints return to the pre-U4b set, so remove
-- variants/suppliers/khaata/wholesale grants first.
drop trigger if exists restock_pack_return on public.transaction_return_items;
drop function if exists app.restock_pack_return();
drop table if exists public.platform_invoices;
drop table if exists public.customer_product_prices;
drop table if exists public.branch_variant_inventory;
drop function if exists public.set_product_trade_fields(uuid, uuid, numeric, text, numeric, numeric, text);
drop function if exists public.save_product_variant(uuid, uuid, uuid, uuid, text, text, text, numeric, numeric, numeric, boolean);
drop function if exists public.set_customer_price_tier(uuid, uuid, text);
drop function if exists public.set_customer_product_price(uuid, uuid, uuid, numeric);
drop function if exists public.list_customer_product_prices(uuid, uuid);
drop function if exists public.list_terminal_customer_prices(uuid, text, uuid);
drop function if exists public.update_platform_subscription(uuid, text, text, timestamptz, integer, numeric);
drop function if exists public.create_platform_invoice(uuid, numeric, date, date, date, text, uuid);
drop function if exists public.list_platform_invoices(uuid);
drop function if exists public.record_platform_invoice_payment(uuid, text, text, timestamptz);
drop function if exists public.void_platform_invoice(uuid);
alter table public.products drop column if exists wholesale_price, drop column if exists pack_label,
  drop column if exists pack_size, drop column if exists pack_price, drop column if exists pack_barcode;
alter table public.product_variants drop column if exists price, drop column if exists wholesale_price;
alter table public.customers drop column if exists price_tier;
alter table public.stores drop column if exists wholesale_open;
alter table public.transaction_items drop column if exists unit_type, drop column if exists pack_size;
alter table public.platform_clients drop column if exists subscription_status,
  drop column if exists current_period_end, drop column if exists grace_days;
