-- U4b Myanmar moat part 2: wholesale + pack/carton units, real variants,
-- offline returns support, super-admin billing basics.
--
-- Wholesale: customers carry a price_tier; products/variants carry
-- wholesale prices; per-customer override prices win over both. The sale
-- base RPC recomputes every line price server-side (override > variant
-- wholesale > product wholesale > variant absolute price > price+delta),
-- so a tampered terminal cannot invent prices. Wholesale tier sales are
-- honoured for wholesale customers, manager terminals, or shops that
-- leave stores.wholesale_open on (default, for walk-in wholesale trade).
-- Pack/carton: 1 pack = pack_size base units at pack_price with its own
-- barcode; cart quantity counts packs, stock/FEFO/movements move base
-- units, receiving converts packs to base units and pack cost to unit
-- cost. Pack returns restock the remaining base units via trigger.
-- Variants: catalog RPCs return variants with branch stock
-- (branch_variant_inventory, seeded to the default branch from legacy
-- variant stock); variants have own price/wholesale/barcode/stock and
-- sell/receive/return end to end. Variants + suppliers + khaata +
-- wholesale become sellable modules, gated by plan for new grants.
-- Offline returns need no new server object: the frontend queues them
-- with the existing clientReturnId idempotency and syncs under a
-- manager terminal. Billing: platform_clients gain subscription status,
-- period end and grace days; platform_invoices records invoices and
-- payments received outside the system (no payment gateway). Suspended/
-- cancelled or past period+grace shops cannot open (frontend gate;
-- module grants are plan-gated server-side above).
--
-- Apply AFTER U4a 20261220180000 (and U1-U3 before it). Frontend is
-- tolerant pre-migration: wholesale/pack/variant fields simply absent
-- from catalogs, billing panel shows a migration note, queued trade
-- field updates retry after the migration. Idempotent: safe to re-run.

do $$
begin
  if to_regprocedure('public.record_supplier_payable(uuid, uuid, numeric, numeric, text, date, text, text, uuid)') is null then
    raise exception 'U4b aborted: apply U1, U2, U3 and U4a migrations first.';
  end if;
end;
$$;

-- ------------------------------------------------------------ trade fields
alter table public.products
  add column if not exists wholesale_price numeric(14, 2),
  add column if not exists pack_label text,
  add column if not exists pack_size numeric(14, 3),
  add column if not exists pack_price numeric(14, 2),
  add column if not exists pack_barcode text;
alter table public.products drop constraint if exists products_trade_fields_check;
alter table public.products add constraint products_trade_fields_check check (
  (wholesale_price is null or wholesale_price >= 0)
  and (pack_size is null or pack_size > 1)
  and (pack_price is null or pack_price >= 0)
);
create index if not exists idx_products_pack_barcode
  on public.products (store_id, pack_barcode) where pack_barcode is not null;

alter table public.product_variants
  add column if not exists price numeric(14, 2),
  add column if not exists wholesale_price numeric(14, 2),
  add column if not exists updated_at timestamptz not null default now();
alter table public.product_variants drop constraint if exists product_variants_price_check;
alter table public.product_variants add constraint product_variants_price_check check (
  (price is null or price >= 0) and (wholesale_price is null or wholesale_price >= 0)
);

alter table public.customers
  add column if not exists price_tier text not null default 'retail';
alter table public.customers drop constraint if exists customers_price_tier_check;
alter table public.customers add constraint customers_price_tier_check
  check (price_tier in ('retail', 'wholesale'));

create table if not exists public.customer_product_prices (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  price numeric(14, 2) not null check (price >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, customer_id, product_id)
);
alter table public.customer_product_prices enable row level security;
revoke all on table public.customer_product_prices from public, anon, authenticated;

create table if not exists public.branch_variant_inventory (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid not null references public.branches(id) on delete cascade,
  variant_id uuid not null references public.product_variants(id) on delete cascade,
  quantity numeric(14, 3) not null default 0,
  updated_at timestamptz not null default now(),
  unique (branch_id, variant_id)
);
alter table public.branch_variant_inventory enable row level security;
revoke all on table public.branch_variant_inventory from public, anon, authenticated;

-- Seed: legacy variant stock belongs to the default branch; other
-- branches start at zero and receive their own stock.
insert into public.branch_variant_inventory (store_id, branch_id, variant_id, quantity)
select variant_row.store_id, branch_row.id, variant_row.id,
  case when branch_row.is_default then variant_row.stock else 0 end
from public.product_variants variant_row
join public.branches branch_row on branch_row.store_id = variant_row.store_id
on conflict (branch_id, variant_id) do nothing;

alter table public.stores
  add column if not exists wholesale_open boolean not null default true;

alter table public.transaction_items
  add column if not exists unit_type text not null default 'base',
  add column if not exists pack_size numeric(14, 3);
alter table public.transaction_items drop constraint if exists transaction_items_unit_type_check;
alter table public.transaction_items add constraint transaction_items_unit_type_check
  check (unit_type in ('base', 'pack'));

-- ------------------------------------------------------------ modules/plans
alter table public.store_modules drop constraint if exists store_modules_supported_module_key;
alter table public.store_modules add constraint store_modules_supported_module_key
  check (module_key in (
    'manual_sales', 'camera_scan', 'hardware_scan', 'counters', 'customers',
    'reports', 'browser_print', 'escpos_print', 'multi_branch',
    'expense_management', 'profit_loss_reports', 'open_orders',
    'business_calculator', 'business_targets',
    'variants', 'suppliers', 'khaata', 'wholesale'
  ));
alter table public.platform_clients drop constraint if exists platform_clients_supported_modules;
alter table public.platform_clients add constraint platform_clients_supported_modules
  check (
    cardinality(modules) > 0
    and modules <@ array[
      'manual_sales', 'camera_scan', 'hardware_scan', 'counters', 'customers',
      'reports', 'browser_print', 'escpos_print', 'multi_branch',
      'expense_management', 'profit_loss_reports', 'open_orders',
      'business_calculator', 'business_targets',
      'variants', 'suppliers', 'khaata', 'wholesale'
    ]::text[]
  );

create or replace function app.plan_modules(plan_value text)
returns text[]
language sql immutable
as $$
  select case plan_value
    when 'starter' then array['manual_sales','camera_scan','hardware_scan','counters','customers','reports','browser_print','escpos_print']
    when 'growth' then array['manual_sales','camera_scan','hardware_scan','counters','customers','reports','browser_print','escpos_print','variants','suppliers','khaata','expense_management','open_orders','business_calculator','business_targets']
    when 'pro' then array['manual_sales','camera_scan','hardware_scan','counters','customers','reports','browser_print','escpos_print','variants','suppliers','khaata','expense_management','open_orders','business_calculator','business_targets','wholesale','multi_branch','profit_loss_reports']
    when 'enterprise' then array['manual_sales','camera_scan','hardware_scan','counters','customers','reports','browser_print','escpos_print','variants','suppliers','khaata','expense_management','open_orders','business_calculator','business_targets','wholesale','multi_branch','profit_loss_reports']
    else array[]::text[]
  end;
$$;
revoke all on function app.plan_modules(text) from public, anon, authenticated;

-- ------------------------------------------------------------ variants json
create or replace function app.product_variants_json(
  target_store_id uuid,
  target_branch_id uuid,
  target_product_id uuid
)
returns jsonb
language sql stable security definer set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'id', variant_row.id,
    'label', variant_row.label,
    'sku', variant_row.sku,
    'barcode', variant_row.barcode,
    'priceDelta', variant_row.price_delta,
    'price', variant_row.price,
    'wholesalePrice', variant_row.wholesale_price,
    'stock', coalesce(inventory_row.quantity, 0),
    'isActive', variant_row.is_active
  )) order by variant_row.label, variant_row.id), '[]'::jsonb)
  from public.product_variants variant_row
  left join public.branch_variant_inventory inventory_row
    on inventory_row.branch_id = target_branch_id
    and inventory_row.variant_id = variant_row.id
  where variant_row.store_id = target_store_id
    and variant_row.product_id = target_product_id;
$$;
revoke all on function app.product_variants_json(uuid, uuid, uuid) from public, anon, authenticated;

drop function if exists public.get_owner_catalog(uuid, uuid);
create function public.get_owner_catalog(
  target_store_id uuid,
  target_branch_id uuid
)
returns table (
  id uuid, store_id uuid, branch_id uuid, counter_id uuid, name text,
  name_mm text, sku text, barcode text, qr_code text, price numeric,
  cost numeric, stock numeric, low_stock_threshold numeric,
  tracking_modes text[], custom_fields jsonb, is_active boolean,
  lots jsonb, expiry_alert_days integer, expired_sale_policy text,
  variants jsonb, wholesale_price numeric, pack_label text,
  pack_size numeric, pack_price numeric, pack_barcode text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_branch_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Catalog access denied';
  end if;
  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);
  return query
  select
    product_row.id, product_row.store_id, resolved_branch_id,
    product_row.counter_id, product_row.name, product_row.name_mm,
    product_row.sku, product_row.barcode, product_row.qr_code,
    product_row.price, product_row.cost,
    coalesce(inventory.quantity, 0), product_row.low_stock_threshold,
    product_row.tracking_modes, product_row.custom_fields, product_row.is_active,
    app.product_lots_json(target_store_id, resolved_branch_id, product_row.id, true),
    store_row.expiry_alert_days, store_row.expired_sale_policy,
    app.product_variants_json(target_store_id, resolved_branch_id, product_row.id),
    product_row.wholesale_price, product_row.pack_label,
    product_row.pack_size, product_row.pack_price, product_row.pack_barcode
  from public.products product_row
  join public.stores store_row on store_row.id = product_row.store_id
  left join public.branch_inventory inventory
    on inventory.branch_id = resolved_branch_id
    and inventory.product_id = product_row.id
  where product_row.store_id = target_store_id
    and product_row.is_active = true
  order by product_row.created_at desc, product_row.id desc;
end;
$$;

drop function if exists public.get_terminal_catalog(uuid, text);
create function public.get_terminal_catalog(
  target_store_id uuid,
  terminal_token text
)
returns table (
  id uuid, store_id uuid, branch_id uuid, counter_id uuid, name text,
  name_mm text, sku text, barcode text, qr_code text, price numeric,
  cost numeric, stock numeric, low_stock_threshold numeric,
  tracking_modes text[], custom_fields jsonb, is_active boolean,
  lots jsonb, expiry_alert_days integer, expired_sale_policy text,
  variants jsonb, wholesale_price numeric, pack_label text,
  pack_size numeric, pack_price numeric, pack_barcode text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  terminal_identity record;
begin
  select * into terminal_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);
  if terminal_identity.device_id is null then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;
  return query
  select
    product_row.id, product_row.store_id, terminal_identity.branch_id,
    product_row.counter_id, product_row.name, product_row.name_mm,
    product_row.sku, product_row.barcode, product_row.qr_code,
    product_row.price, 0::numeric,
    coalesce(inventory.quantity, 0), product_row.low_stock_threshold,
    product_row.tracking_modes,
    jsonb_strip_nulls(jsonb_build_object(
      'category', product_row.custom_fields ->> 'category',
      'color', product_row.custom_fields ->> 'color',
      'unitLabel', product_row.custom_fields ->> 'unitLabel',
      'shelfCode', product_row.custom_fields ->> 'shelfCode'
    )),
    product_row.is_active,
    -- Terminal lots carry no unit cost (cashier cost-leak rule).
    app.product_lots_json(target_store_id, terminal_identity.branch_id, product_row.id, false),
    store_row.expiry_alert_days, store_row.expired_sale_policy,
    app.product_variants_json(target_store_id, terminal_identity.branch_id, product_row.id),
    product_row.wholesale_price, product_row.pack_label,
    product_row.pack_size, product_row.pack_price, product_row.pack_barcode
  from public.products product_row
  join public.stores store_row on store_row.id = product_row.store_id
  left join public.branch_inventory inventory
    on inventory.branch_id = terminal_identity.branch_id
    and inventory.product_id = product_row.id
  where product_row.store_id = target_store_id
    and product_row.is_active = true
  order by product_row.created_at desc, product_row.id desc;
end;
$$;

revoke all on function public.get_owner_catalog(uuid, uuid) from public, anon;
revoke all on function public.get_terminal_catalog(uuid, text) from public;
grant execute on function public.get_owner_catalog(uuid, uuid) to authenticated;
grant execute on function public.get_terminal_catalog(uuid, text) to anon, authenticated;

-- ------------------------------------------------------------ trade RPCs
create or replace function public.set_product_trade_fields(
  target_store_id uuid,
  target_product_id uuid,
  wholesale_price_value numeric default null,
  pack_label_value text default null,
  pack_size_value numeric default null,
  pack_price_value numeric default null,
  pack_barcode_value text default null
)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can set wholesale/pack fields';
  end if;
  if (pack_size_value is null) <> (pack_price_value is null) then
    raise exception 'Pack size and pack price must be set together';
  end if;
  update public.products product_row
  set wholesale_price = wholesale_price_value,
      pack_label = nullif(btrim(coalesce(pack_label_value, '')), ''),
      pack_size = pack_size_value,
      pack_price = pack_price_value,
      pack_barcode = nullif(btrim(coalesce(pack_barcode_value, '')), ''),
      updated_at = now()
  where product_row.id = target_product_id
    and product_row.store_id = target_store_id;
  if not found then
    raise exception 'Product was not found in this shop';
  end if;
  perform app.log_pos_audit(target_store_id, null, 'product_trade_fields',
    'product', target_product_id, null, null,
    jsonb_build_object('wholesalePrice', wholesale_price_value,
      'packSize', pack_size_value, 'packPrice', pack_price_value));
end;
$$;

create or replace function public.save_product_variant(
  target_store_id uuid,
  target_product_id uuid,
  target_variant_id uuid default null,
  target_branch_id uuid default null,
  variant_label text default null,
  variant_sku text default null,
  variant_barcode text default null,
  variant_price numeric default null,
  variant_wholesale_price numeric default null,
  variant_stock numeric default null,
  variant_is_active boolean default true
)
returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  resolved_branch_id uuid;
  saved_variant_id uuid;
  previous_branch_stock numeric;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can manage variants';
  end if;
  if length(btrim(coalesce(variant_label, ''))) = 0
     or length(btrim(coalesce(variant_sku, ''))) = 0 then
    raise exception 'Variant label and SKU are required';
  end if;
  if not exists (
    select 1 from public.products product_row
    where product_row.id = target_product_id
      and product_row.store_id = target_store_id
  ) then
    raise exception 'Product was not found in this shop';
  end if;
  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);

  if target_variant_id is null then
    insert into public.product_variants (
      store_id, product_id, label, sku, barcode, price, wholesale_price,
      stock, is_active
    ) values (
      target_store_id, target_product_id, btrim(variant_label), btrim(variant_sku),
      nullif(btrim(coalesce(variant_barcode, '')), ''),
      variant_price, variant_wholesale_price, coalesce(variant_stock, 0),
      coalesce(variant_is_active, true)
    )
    returning id into saved_variant_id;
    insert into public.branch_variant_inventory (store_id, branch_id, variant_id, quantity)
    select target_store_id, branch_row.id, saved_variant_id,
      case when branch_row.id = resolved_branch_id then coalesce(variant_stock, 0) else 0 end
    from public.branches branch_row
    where branch_row.store_id = target_store_id
    on conflict (branch_id, variant_id) do nothing;
  else
    update public.product_variants variant_row
    set label = btrim(variant_label),
        sku = btrim(variant_sku),
        barcode = nullif(btrim(coalesce(variant_barcode, '')), ''),
        price = variant_price,
        wholesale_price = variant_wholesale_price,
        is_active = coalesce(variant_is_active, true),
        updated_at = now()
    where variant_row.id = target_variant_id
      and variant_row.product_id = target_product_id
      and variant_row.store_id = target_store_id
    returning variant_row.id into saved_variant_id;
    if saved_variant_id is null then
      raise exception 'Variant was not found for this product';
    end if;
    if variant_stock is not null then
      select inventory_row.quantity into previous_branch_stock
      from public.branch_variant_inventory inventory_row
      where inventory_row.branch_id = resolved_branch_id
        and inventory_row.variant_id = saved_variant_id
      for update;
      insert into public.branch_variant_inventory (store_id, branch_id, variant_id, quantity)
      values (target_store_id, resolved_branch_id, saved_variant_id, variant_stock)
      on conflict (branch_id, variant_id)
      do update set quantity = excluded.quantity, updated_at = now();
      update public.product_variants variant_row
      set stock = greatest(0, variant_row.stock + variant_stock - coalesce(previous_branch_stock, 0))
      where variant_row.id = saved_variant_id;
    end if;
  end if;
  perform app.log_pos_audit(target_store_id, resolved_branch_id, 'product_variant_saved',
    'product', target_product_id, variant_label, null,
    jsonb_build_object('variantId', saved_variant_id, 'sku', variant_sku,
      'price', variant_price, 'stock', variant_stock));
  return saved_variant_id;
end;
$$;

create or replace function public.set_customer_price_tier(
  target_store_id uuid,
  target_customer_id uuid,
  price_tier_value text
)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can set customer price tiers';
  end if;
  if price_tier_value not in ('retail', 'wholesale') then
    raise exception 'Price tier must be retail or wholesale';
  end if;
  update public.customers customer_row
  set price_tier = price_tier_value, updated_at = now()
  where customer_row.id = target_customer_id
    and customer_row.store_id = target_store_id;
  if not found then
    raise exception 'Customer was not found in this shop';
  end if;
end;
$$;

create or replace function public.set_customer_product_price(
  target_store_id uuid,
  target_customer_id uuid,
  target_product_id uuid,
  override_price numeric default null
)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can set customer special prices';
  end if;
  if override_price is null then
    delete from public.customer_product_prices override_row
    where override_row.store_id = target_store_id
      and override_row.customer_id = target_customer_id
      and override_row.product_id = target_product_id;
    return;
  end if;
  if override_price < 0 then
    raise exception 'Special price cannot be negative';
  end if;
  insert into public.customer_product_prices (store_id, customer_id, product_id, price)
  values (target_store_id, target_customer_id, target_product_id, override_price)
  on conflict (store_id, customer_id, product_id)
  do update set price = excluded.price, updated_at = now();
end;
$$;

create or replace function public.list_customer_product_prices(
  target_store_id uuid,
  target_customer_id uuid
)
returns table (product_id uuid, price numeric)
language plpgsql security definer set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can view customer special prices';
  end if;
  return query
  select override_row.product_id, override_row.price
  from public.customer_product_prices override_row
  where override_row.store_id = target_store_id
    and override_row.customer_id = target_customer_id;
end;
$$;

create or replace function public.list_terminal_customer_prices(
  target_store_id uuid,
  terminal_token text,
  target_customer_id uuid
)
returns table (product_id uuid, price numeric)
language plpgsql security definer set search_path = public
as $$
declare
  terminal_identity record;
begin
  select * into terminal_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);
  if terminal_identity.device_id is null then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;
  return query
  select override_row.product_id, override_row.price
  from public.customer_product_prices override_row
  where override_row.store_id = target_store_id
    and override_row.customer_id = target_customer_id;
end;
$$;

-- Pack returns: the return base restocks `quantity` base units; a pack
-- line must restock quantity * pack_size, so add the remainder here.
-- Variant branch stock is restored the same way.
create or replace function app.restock_pack_return()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  original_item record;
  return_branch_id uuid;
  return_store_id uuid;
  extra_quantity numeric;
begin
  if not new.restocked then
    return new;
  end if;
  select item_row.product_id, item_row.variant_id, item_row.unit_type, item_row.pack_size
  into original_item
  from public.transaction_items item_row
  where item_row.id = new.original_transaction_item_id;
  if original_item.product_id is null then
    return new;
  end if;
  select transaction_row.branch_id, return_row.store_id
  into return_branch_id, return_store_id
  from public.transaction_returns return_row
  join public.transactions transaction_row
    on transaction_row.id = return_row.return_transaction_id
  where return_row.id = new.return_id;
  if original_item.variant_id is not null and return_branch_id is not null then
    insert into public.branch_variant_inventory (store_id, branch_id, variant_id, quantity)
    values (return_store_id, return_branch_id, original_item.variant_id, new.quantity)
    on conflict (branch_id, variant_id)
    do update set quantity = public.branch_variant_inventory.quantity + excluded.quantity,
                  updated_at = now();
  end if;
  if original_item.unit_type = 'pack' and coalesce(original_item.pack_size, 1) > 1 then
    extra_quantity := new.quantity * (original_item.pack_size - 1);
    update public.products product_row
    set stock = product_row.stock + extra_quantity, updated_at = now()
    where product_row.id = original_item.product_id
      and product_row.store_id = return_store_id;
    if return_branch_id is not null then
      update public.branch_inventory inventory_row
      set quantity = inventory_row.quantity + extra_quantity
      where inventory_row.branch_id = return_branch_id
        and inventory_row.product_id = original_item.product_id;
    end if;
    if original_item.variant_id is not null then
      update public.product_variants variant_row
      set stock = variant_row.stock + extra_quantity
      where variant_row.id = original_item.variant_id;
      if return_branch_id is not null then
        update public.branch_variant_inventory inventory_row
        set quantity = inventory_row.quantity + extra_quantity, updated_at = now()
        where inventory_row.branch_id = return_branch_id
          and inventory_row.variant_id = original_item.variant_id;
      end if;
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists restock_pack_return on public.transaction_return_items;
create trigger restock_pack_return
after insert on public.transaction_return_items
for each row execute function app.restock_pack_return();

-- ------------------------------------------------------------ billing
alter table public.platform_clients
  add column if not exists subscription_status text not null default 'trial',
  add column if not exists current_period_end timestamptz,
  add column if not exists grace_days integer not null default 7;
alter table public.platform_clients drop constraint if exists platform_clients_subscription_status_check;
alter table public.platform_clients add constraint platform_clients_subscription_status_check
  check (subscription_status in ('trial', 'active', 'grace', 'past_due', 'suspended', 'cancelled'));
alter table public.platform_clients drop constraint if exists platform_clients_grace_days_check;
alter table public.platform_clients add constraint platform_clients_grace_days_check
  check (grace_days between 0 and 90);
update public.platform_clients client_row
set current_period_end = coalesce(client_row.current_period_end, client_row.trial_ends_at)
where client_row.current_period_end is null;

create table if not exists public.platform_invoices (
  id uuid primary key default extensions.gen_random_uuid(),
  client_id uuid not null references public.platform_clients(id) on delete cascade,
  period_start date,
  period_end date,
  amount numeric(14, 2) not null check (amount > 0),
  status text not null default 'issued' check (status in ('draft', 'issued', 'paid', 'void')),
  due_date date,
  paid_at timestamptz,
  payment_method text,
  reference text,
  note text,
  client_invoice_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists idx_platform_invoices_client_entry
  on public.platform_invoices (client_invoice_id) where client_invoice_id is not null;
create index if not exists idx_platform_invoices_client
  on public.platform_invoices (client_id, created_at desc);
alter table public.platform_invoices enable row level security;
revoke all on table public.platform_invoices from public, anon, authenticated;

create or replace function public.update_platform_subscription(
  target_client_id uuid,
  plan_value text,
  subscription_status_value text,
  current_period_end_value timestamptz default null,
  grace_days_value integer default 7,
  monthly_price_value numeric default null
)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if not app.is_platform_admin() then
    raise exception 'Platform admin access is required';
  end if;
  if plan_value not in ('starter', 'growth', 'pro', 'enterprise') then
    raise exception 'Plan is not supported';
  end if;
  if subscription_status_value not in ('trial', 'active', 'grace', 'past_due', 'suspended', 'cancelled') then
    raise exception 'Subscription status is not supported';
  end if;
  update public.platform_clients client_row
  set plan = plan_value,
      subscription_status = subscription_status_value,
      current_period_end = coalesce(current_period_end_value, client_row.current_period_end),
      grace_days = greatest(0, least(coalesce(grace_days_value, 7), 90)),
      monthly_price = coalesce(monthly_price_value, client_row.monthly_price),
      updated_at = now()
  where client_row.id = target_client_id;
  if not found then
    raise exception 'Client was not found';
  end if;
end;
$$;

create or replace function public.create_platform_invoice(
  target_client_id uuid,
  invoice_amount numeric,
  invoice_period_start date default null,
  invoice_period_end date default null,
  invoice_due_date date default null,
  invoice_note text default null,
  client_invoice_id uuid default null
)
returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  existing_id uuid;
  new_id uuid;
begin
  if not app.is_platform_admin() then
    raise exception 'Platform admin access is required';
  end if;
  if invoice_amount is null or invoice_amount <= 0 then
    raise exception 'Invoice amount must be greater than zero';
  end if;
  if client_invoice_id is not null then
    select invoice_row.id into existing_id
    from public.platform_invoices invoice_row
    where invoice_row.client_invoice_id = client_invoice_id;
    if existing_id is not null then
      return existing_id;
    end if;
  end if;
  insert into public.platform_invoices (
    client_id, period_start, period_end, amount, status, due_date, note, client_invoice_id
  ) values (
    target_client_id, invoice_period_start, invoice_period_end,
    invoice_amount, 'issued', invoice_due_date, invoice_note, client_invoice_id
  )
  returning id into new_id;
  return new_id;
end;
$$;

create or replace function public.list_platform_invoices(target_client_id uuid)
returns table (
  id uuid, client_id uuid, period_start date, period_end date,
  amount numeric, status text, due_date date, paid_at timestamptz,
  payment_method text, reference text, note text, created_at timestamptz
)
language plpgsql security definer set search_path = public
as $$
begin
  if not app.is_platform_admin() then
    raise exception 'Platform admin access is required';
  end if;
  return query
  select invoice_row.id, invoice_row.client_id, invoice_row.period_start,
    invoice_row.period_end, invoice_row.amount, invoice_row.status,
    invoice_row.due_date, invoice_row.paid_at, invoice_row.payment_method,
    invoice_row.reference, invoice_row.note, invoice_row.created_at
  from public.platform_invoices invoice_row
  where invoice_row.client_id = target_client_id
  order by invoice_row.created_at desc
  limit 200;
end;
$$;

create or replace function public.record_platform_invoice_payment(
  target_invoice_id uuid,
  payment_method_value text,
  payment_reference text default null,
  extend_period_end timestamptz default null
)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  invoice_row public.platform_invoices%rowtype;
begin
  if not app.is_platform_admin() then
    raise exception 'Platform admin access is required';
  end if;
  select * into invoice_row
  from public.platform_invoices row_lock
  where row_lock.id = target_invoice_id
  for update;
  if invoice_row.id is null then
    raise exception 'Invoice was not found';
  end if;
  if invoice_row.status = 'paid' then
    return;
  end if;
  if invoice_row.status = 'void' then
    raise exception 'A void invoice cannot be paid';
  end if;
  update public.platform_invoices row_update
  set status = 'paid', paid_at = now(),
      payment_method = payment_method_value,
      reference = payment_reference,
      updated_at = now()
  where row_update.id = target_invoice_id;
  update public.platform_clients client_row
  set subscription_status = 'active',
      current_period_end = coalesce(extend_period_end, client_row.current_period_end),
      updated_at = now()
  where client_row.id = invoice_row.client_id;
end;
$$;

create or replace function public.void_platform_invoice(target_invoice_id uuid)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if not app.is_platform_admin() then
    raise exception 'Platform admin access is required';
  end if;
  update public.platform_invoices invoice_row
  set status = 'void', updated_at = now()
  where invoice_row.id = target_invoice_id
    and invoice_row.status in ('draft', 'issued');
  if not found then
    raise exception 'Only an unpaid invoice can be voided';
  end if;
end;
$$;

revoke all on function public.set_product_trade_fields(uuid, uuid, numeric, text, numeric, numeric, text) from public, anon;
revoke all on function public.save_product_variant(uuid, uuid, uuid, uuid, text, text, text, numeric, numeric, numeric, boolean) from public, anon;
revoke all on function public.set_customer_price_tier(uuid, uuid, text) from public, anon;
revoke all on function public.set_customer_product_price(uuid, uuid, uuid, numeric) from public, anon;
revoke all on function public.list_customer_product_prices(uuid, uuid) from public, anon;
revoke all on function public.list_terminal_customer_prices(uuid, text, uuid) from public;
revoke all on function public.update_platform_subscription(uuid, text, text, timestamptz, integer, numeric) from public, anon;
revoke all on function public.create_platform_invoice(uuid, numeric, date, date, date, text, uuid) from public, anon;
revoke all on function public.list_platform_invoices(uuid) from public, anon;
revoke all on function public.record_platform_invoice_payment(uuid, text, text, timestamptz) from public, anon;
revoke all on function public.void_platform_invoice(uuid) from public, anon;
grant execute on function public.set_product_trade_fields(uuid, uuid, numeric, text, numeric, numeric, text) to authenticated;
grant execute on function public.save_product_variant(uuid, uuid, uuid, uuid, text, text, text, numeric, numeric, numeric, boolean) to authenticated;
grant execute on function public.set_customer_price_tier(uuid, uuid, text) to authenticated;
grant execute on function public.set_customer_product_price(uuid, uuid, uuid, numeric) to authenticated;
grant execute on function public.list_customer_product_prices(uuid, uuid) to authenticated;
grant execute on function public.list_terminal_customer_prices(uuid, text, uuid) to anon, authenticated;
grant execute on function public.update_platform_subscription(uuid, text, text, timestamptz, integer, numeric) to authenticated;
grant execute on function public.create_platform_invoice(uuid, numeric, date, date, date, text, uuid) to authenticated;
grant execute on function public.list_platform_invoices(uuid) to authenticated;
grant execute on function public.record_platform_invoice_payment(uuid, text, text, timestamptz) to authenticated;
grant execute on function public.void_platform_invoice(uuid) to authenticated;

-- Customer lists gain price_tier (U4a bodies + tier column).
drop function if exists public.list_store_customers(uuid, text, boolean);
create function public.list_store_customers(
  target_store_id uuid,
  search_query text default null,
  include_inactive boolean default false
)
returns table (
  id uuid, store_id uuid, name text, phone text, email text, address text,
  note text, is_active boolean, credit_enabled boolean, credit_limit numeric,
  credit_balance numeric, price_tier text, transaction_count bigint, total_spent numeric,
  last_purchase_at timestamptz, created_at timestamptz, updated_at timestamptz
)
language plpgsql security definer set search_path = public
as $$
declare
  normalized_search text := nullif(lower(btrim(coalesce(search_query, ''))), '');
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Customer access denied';
  end if;
  return query
  select customer_row.id, customer_row.store_id, customer_row.name,
    customer_row.phone, customer_row.email, customer_row.address,
    customer_row.note, customer_row.is_active, customer_row.credit_enabled,
    customer_row.credit_limit, customer_row.credit_balance, customer_row.price_tier,
    count(transaction_row.id) filter (
      where transaction_row.status = 'completed'
        and coalesce(transaction_row.metadata ->> 'source', '') <> 'return')::bigint,
    coalesce(sum(transaction_row.total) filter (where transaction_row.status = 'completed'), 0)::numeric,
    max(transaction_row.created_at) filter (
      where transaction_row.status = 'completed'
        and coalesce(transaction_row.metadata ->> 'source', '') <> 'return'),
    customer_row.created_at, customer_row.updated_at
  from public.customers customer_row
  left join public.transactions transaction_row
    on transaction_row.customer_id = customer_row.id
    and transaction_row.store_id = target_store_id
  where customer_row.store_id = target_store_id
    and (coalesce(include_inactive, false) or customer_row.is_active)
    and (normalized_search is null
      or lower(customer_row.name) like '%' || normalized_search || '%'
      or lower(coalesce(customer_row.phone, '')) like '%' || normalized_search || '%')
  group by customer_row.id
  order by lower(customer_row.name), customer_row.created_at desc
  limit 500;
end;
$$;

drop function if exists public.list_terminal_customers(uuid, text, text);
create function public.list_terminal_customers(
  target_store_id uuid,
  terminal_token text,
  search_query text default null
)
returns table (
  id uuid, name text, phone text,
  credit_enabled boolean, credit_limit numeric, credit_balance numeric, price_tier text
)
language plpgsql security definer set search_path = public
as $$
declare
  terminal_identity record;
  normalized_search text := nullif(lower(btrim(coalesce(search_query, ''))), '');
begin
  select * into terminal_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);
  if terminal_identity.device_id is null then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;
  if not app.store_has_module(target_store_id, 'customers') then
    raise exception 'Customer directory is not enabled for this shop';
  end if;
  if normalized_search is null or char_length(normalized_search) < 2 then
    raise exception 'Enter at least two characters to look up a customer';
  end if;
  return query
  select customer_row.id, customer_row.name, customer_row.phone,
    customer_row.credit_enabled, customer_row.credit_limit, customer_row.credit_balance, customer_row.price_tier
  from public.customers customer_row
  where customer_row.store_id = target_store_id
    and customer_row.is_active = true
    and (lower(customer_row.name) like '%' || normalized_search || '%'
      or lower(coalesce(customer_row.phone, '')) like '%' || normalized_search || '%')
  order by lower(customer_row.name), customer_row.created_at desc
  limit 50;
end;
$$;

drop function if exists public.list_khaata_balances(uuid);
create or replace function public.list_khaata_balances(target_store_id uuid)
returns table (
  customer_id uuid, name text, phone text, credit_enabled boolean,
  credit_limit numeric, credit_balance numeric, price_tier text
)
language plpgsql security definer set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can view the khaata book';
  end if;
  return query
  select customer_row.id, customer_row.name, customer_row.phone,
    customer_row.credit_enabled, customer_row.credit_limit, customer_row.credit_balance, customer_row.price_tier
  from public.customers customer_row
  where customer_row.store_id = target_store_id
    and customer_row.is_active = true
  order by customer_row.credit_balance desc, lower(customer_row.name);
end;
$$;

revoke all on function public.list_store_customers(uuid, text, boolean) from public, anon;
revoke all on function public.list_terminal_customers(uuid, text, text) from public;
revoke all on function public.list_khaata_balances(uuid) from public, anon;
grant execute on function public.list_store_customers(uuid, text, boolean) to authenticated;
grant execute on function public.list_terminal_customers(uuid, text, text) to anon, authenticated;
grant execute on function public.list_khaata_balances(uuid) to authenticated;

-- Receiving with variants (U3 body + marked variant stock movement).
create or replace function public.receive_stock_batch(
  target_store_id uuid,
  target_branch_id uuid default null,
  target_supplier_id uuid default null,
  receipt_reference text default null,
  receipt_note text default null,
  lines jsonb default '[]'::jsonb
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_branch_id uuid;
  line_count integer;
  existing_count integer;
  line_row record;
  receipt_result record;
  lot_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can receive stock';
  end if;
  if target_supplier_id is not null and not exists (
    select 1 from public.suppliers supplier_row
    where supplier_row.id = target_supplier_id
      and supplier_row.store_id = target_store_id
      and supplier_row.is_active = true
  ) then
    raise exception 'Supplier does not belong to this active store';
  end if;
  line_count := coalesce(jsonb_array_length(lines), 0);
  if line_count < 1 or line_count > 200 then
    raise exception 'A stock receipt needs between 1 and 200 lines';
  end if;

  -- Idempotency: a retried batch whose movements all exist is a no-op;
  -- a partially-existing batch is a conflict, never a silent double.
  select count(*) into existing_count
  from jsonb_array_elements(lines) as entry
  join public.inventory_movements movement_row
    on movement_row.id = (entry ->> 'movementId')::uuid
   and movement_row.store_id = target_store_id;
  if existing_count = line_count then
    return line_count;
  elsif existing_count > 0 then
    raise exception 'Part of this stock receipt was already recorded';
  end if;

  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);

  for line_row in
    select
      (entry ->> 'movementId')::uuid as movement_id,
      (entry ->> 'productId')::uuid as product_id,
      nullif(entry ->> 'quantity', '')::numeric as quantity,
      nullif(entry ->> 'unitCost', '')::numeric as unit_cost,
      nullif(entry ->> 'expiryDate', '')::date as expiry_date,
      nullif(btrim(coalesce(entry ->> 'batchNumber', '')), '') as batch_number,
      case when (entry ->> 'variantId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (entry ->> 'variantId')::uuid end as variant_id
    from jsonb_array_elements(lines) as entry
  loop
    if line_row.movement_id is null or line_row.product_id is null
      or line_row.quantity is null or line_row.quantity <= 0
      or line_row.unit_cost is null or line_row.unit_cost < 0 then
      raise exception 'Every receipt line needs a product, positive quantity, and valid unit cost';
    end if;
    if line_row.batch_number is not null and length(line_row.batch_number) > 80 then
      raise exception 'Batch number must be 80 characters or fewer';
    end if;

    if line_row.variant_id is not null and not exists (
      select 1 from public.product_variants variant_row
      where variant_row.id = line_row.variant_id
        and variant_row.product_id = line_row.product_id
        and variant_row.store_id = target_store_id
        and variant_row.is_active = true
    ) then
      raise exception 'Variant was not found for this product';
    end if;
    select * into receipt_result
    from public.receive_stock_with_supplier(
      target_store_id, line_row.product_id, resolved_branch_id,
      line_row.quantity, line_row.unit_cost,
      receipt_reference, receipt_note,
      line_row.movement_id, target_supplier_id
    );

    if line_row.variant_id is not null then
      insert into public.branch_variant_inventory (store_id, branch_id, variant_id, quantity)
      values (target_store_id, resolved_branch_id, line_row.variant_id, line_row.quantity)
      on conflict (branch_id, variant_id)
      do update set quantity = public.branch_variant_inventory.quantity + excluded.quantity,
                    updated_at = now();
      update public.product_variants variant_row
      set stock = variant_row.stock + line_row.quantity
      where variant_row.id = line_row.variant_id;
      update public.inventory_movements movement_row
      set variant_id = line_row.variant_id
      where movement_row.id = line_row.movement_id
        and movement_row.store_id = target_store_id;
    end if;
    if line_row.expiry_date is not null or line_row.batch_number is not null then
      insert into public.stock_items (
        store_id, branch_id, product_id, batch_number, expiry_date,
        quantity, status, unit_cost, supplier_id, received_movement_id
      ) values (
        target_store_id, resolved_branch_id, line_row.product_id,
        line_row.batch_number, line_row.expiry_date,
        line_row.quantity, 'available', line_row.unit_cost,
        target_supplier_id, line_row.movement_id
      )
      on conflict (received_movement_id) where received_movement_id is not null
      do nothing
      returning id into lot_id;
      if lot_id is not null then
        update public.inventory_movements movement_row
        set stock_item_id = lot_id
        where movement_row.id = line_row.movement_id
          and movement_row.store_id = target_store_id;
      end if;
    end if;
  end loop;

  perform app.log_pos_audit(
    target_store_id, resolved_branch_id, 'stock_received_batch',
    'inventory', null, receipt_reference, null,
    jsonb_build_object('lines', line_count, 'supplierId', target_supplier_id)
  );
  return line_count;
end;
$$;

revoke all on function public.receive_stock_batch(uuid, uuid, uuid, text, text, jsonb) from public, anon;
grant execute on function public.receive_stock_batch(uuid, uuid, uuid, text, text, jsonb) to authenticated;

-- Sale base with wholesale/pack/variant pricing (S1 body + marked U4b).
create or replace function public.record_offline_transaction_base(
  transaction_payload jsonb,
  terminal_token text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  target_store_id uuid;
  inserted_transaction_id uuid;
  existing_store_id uuid;
  line_item jsonb;
  payment_item jsonb;
  line_quantity numeric;
  line_unit_price numeric;
  line_unit_cost numeric;
  target_product_id uuid;
  target_variant_id uuid;
  target_counter_id uuid;
  next_stock numeric;
  product_counter_id uuid;
  product_unit_price numeric;
  product_unit_cost numeric;
  product_name_value text;
  product_sku_value text;
  variant_price_delta numeric;
  variant_sku_value text;
  stated_subtotal numeric;
  stated_discount numeric;
  stated_tax numeric;
  stated_total numeric;
  stated_rounding_adjustment numeric;
  derived_rounding_adjustment numeric;
  computed_subtotal numeric := 0;
  payment_total numeric := 0;
  item_count integer := 0;
  -- U4b wholesale/pack/variant pricing
  sale_customer_id uuid;
  sale_price_tier text;
  wholesale_allowed boolean := false;
  customer_override_price numeric;
  product_wholesale_price numeric;
  product_pack_size numeric;
  product_pack_price numeric;
  variant_absolute_price numeric;
  variant_wholesale_price numeric;
  line_unit_type text;
  line_base_quantity numeric;
  terminal_role text;
  configured_branch uuid;
begin
  target_store_id := nullif(transaction_payload ->> 'storeId', '')::uuid;

  if target_store_id is null or nullif(btrim(coalesce(transaction_payload ->> 'localId', '')), '') is null then
    raise exception 'Transaction payload is missing storeId or localId';
  end if;

  if not app.can_access_store(target_store_id)
    and not app.can_use_cashier_terminal(target_store_id, terminal_token) then
    raise exception 'Store access denied';
  end if;

  if terminal_token is not null and btrim(terminal_token) <> '' then
    update public.cashier_terminal_sessions
    set last_used_at = now()
    where store_id = target_store_id
      and token_hash = encode(extensions.digest(terminal_token, 'sha256'), 'hex')
      and revoked_at is null;
  end if;

  select id, store_id
  into inserted_transaction_id, existing_store_id
  from public.transactions
  where store_id = target_store_id
    and local_id = transaction_payload ->> 'localId';

  if found then
    return inserted_transaction_id;
  end if;

  if jsonb_typeof(coalesce(transaction_payload -> 'items', 'null'::jsonb)) <> 'array'
    or jsonb_array_length(coalesce(transaction_payload -> 'items', '[]'::jsonb)) = 0 then
    raise exception 'A completed transaction must contain at least one item';
  end if;

  if jsonb_typeof(coalesce(transaction_payload -> 'payments', 'null'::jsonb)) <> 'array'
    or jsonb_array_length(coalesce(transaction_payload -> 'payments', '[]'::jsonb)) = 0 then
    raise exception 'A completed transaction must contain a payment';
  end if;

  -- U4b: wholesale prices are honoured only for a wholesale-tier
  -- customer, a manager terminal, or when the shop leaves wholesale open
  -- (stores.wholesale_open, default true for walk-in wholesale trade).
  sale_price_tier := coalesce(transaction_payload ->> 'priceTier', 'retail');
  if sale_price_tier = 'wholesale' then
    if coalesce(transaction_payload ->> 'customerId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      sale_customer_id := (transaction_payload ->> 'customerId')::uuid;
    end if;
    select identity_row.member_role into terminal_role
    from app.cashier_terminal_identity(target_store_id, terminal_token) identity_row;
    wholesale_allowed := terminal_role = 'manager'
      or coalesce((select store_row.wholesale_open from public.stores store_row
                   where store_row.id = target_store_id), true)
      or exists (select 1 from public.customers customer_row
                 where customer_row.id = sale_customer_id
                   and customer_row.store_id = target_store_id
                   and customer_row.price_tier = 'wholesale');
    if not wholesale_allowed then
      raise exception 'Wholesale pricing is not allowed for this sale';
    end if;
  elsif coalesce(transaction_payload ->> 'customerId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    sale_customer_id := (transaction_payload ->> 'customerId')::uuid;
  end if;
  if nullif(current_setting('app.nexamint_branch_id', true), '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    configured_branch := nullif(current_setting('app.nexamint_branch_id', true), '')::uuid;
  end if;

  stated_subtotal := coalesce(nullif(transaction_payload #>> '{totals,subtotal}', '')::numeric, 0);
  stated_discount := coalesce(nullif(transaction_payload #>> '{totals,discount}', '')::numeric, 0);
  stated_tax := coalesce(nullif(transaction_payload #>> '{totals,tax}', '')::numeric, 0);
  stated_total := coalesce(nullif(transaction_payload #>> '{totals,total}', '')::numeric, 0);
  -- Whole-kyat rounding: the adjustment is derived on the server from the
  -- stated totals, never trusted from the client. A client-supplied
  -- roundingAdjustment is only checked for consistency (see below); legacy
  -- payloads that predate the field simply omit it.
  stated_rounding_adjustment := nullif(transaction_payload #>> '{totals,roundingAdjustment}', '')::numeric;
  derived_rounding_adjustment := round(
    stated_total - (stated_subtotal - stated_discount + stated_tax), 2
  );

  if stated_subtotal < 0 or stated_discount < 0 or stated_tax < 0 or stated_total < 0 then
    raise exception 'Transaction totals cannot be negative';
  end if;

  insert into public.transactions (
    store_id,
    local_id,
    transaction_number,
    status,
    subtotal,
    discount,
    tax,
    total,
    rounding_adjustment,
    metadata,
    created_at
  )
  values (
    target_store_id,
    transaction_payload ->> 'localId',
    coalesce(nullif(btrim(transaction_payload ->> 'transactionNumber'), ''), 'POS-' || (transaction_payload ->> 'localId')),
    'completed',
    stated_subtotal,
    stated_discount,
    stated_tax,
    stated_total,
    derived_rounding_adjustment,
    jsonb_build_object(
      'storeName', transaction_payload ->> 'storeName',
      'cashierName', transaction_payload ->> 'cashierName',
      'source', 'offline_queue',
      'roundingAdjustment', derived_rounding_adjustment
    ),
    coalesce((transaction_payload ->> 'createdAt')::timestamptz, now())
  )
  on conflict (store_id, local_id) do nothing
  returning id into inserted_transaction_id;

  if inserted_transaction_id is null then
    select id into inserted_transaction_id
    from public.transactions
    where store_id = target_store_id
      and local_id = transaction_payload ->> 'localId';
    return inserted_transaction_id;
  end if;

  -- S1 (s1_sorted_sale_lines): process lines in a deterministic lock order
  -- (product_id, then variant_id, then payload order; manual lines last) so
  -- two terminals selling the same products in opposite cart order cannot
  -- deadlock on product / variant / branch-inventory row locks. Money math
  -- is order-independent; only transaction_items insertion order changes.
  for line_item in
    select line_entry.value
    from jsonb_array_elements(transaction_payload -> 'items')
      with ordinality as line_entry(value, ordinality)
    order by
      case
        when line_entry.value ->> 'productId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (line_entry.value ->> 'productId')::uuid
      end nulls last,
      case
        when line_entry.value ->> 'variantId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (line_entry.value ->> 'variantId')::uuid
      end nulls last,
      line_entry.ordinality
  loop
    variant_price_delta := null;
    variant_sku_value := null;
    variant_absolute_price := null;
    variant_wholesale_price := null;
    customer_override_price := null;
    line_unit_type := coalesce(line_item ->> 'unitType', 'base');
    line_quantity := coalesce(nullif(line_item ->> 'quantity', '')::numeric, 0);
    line_unit_price := coalesce(nullif(line_item ->> 'unitPrice', '')::numeric, 0);
    line_unit_cost := coalesce(nullif(line_item ->> 'unitCost', '')::numeric, 0);
    target_product_id := case
      when line_item ->> 'productId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (line_item ->> 'productId')::uuid
      else null
    end;
    target_variant_id := case
      when line_item ->> 'variantId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (line_item ->> 'variantId')::uuid
      else null
    end;
    target_counter_id := case
      when line_item ->> 'counterId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (line_item ->> 'counterId')::uuid
      else null
    end;

    if line_quantity <= 0 then
      raise exception 'Transaction line quantity must be greater than zero';
    end if;

    if target_product_id is not null then
      select product_row.wholesale_price, product_row.pack_size, product_row.pack_price
      into product_wholesale_price, product_pack_size, product_pack_price
      from public.products product_row
      where product_row.id = target_product_id and product_row.store_id = target_store_id;
      if line_unit_type = 'pack' then
        if coalesce(product_pack_size, 0) <= 1 or product_pack_price is null then
          raise exception 'Pack selling is not configured for this product';
        end if;
        line_base_quantity := line_quantity * product_pack_size;
      else
        line_base_quantity := line_quantity;
      end if;
      update public.products
      set
        stock = stock - line_base_quantity,
        updated_at = now()
      where id = target_product_id
        and store_id = target_store_id
        and is_active = true
        and stock >= line_base_quantity
      returning stock, counter_id, price, cost, name, sku
      into next_stock, product_counter_id, product_unit_price, product_unit_cost, product_name_value, product_sku_value;

      if next_stock is null then
        raise exception 'Product was not found, is inactive, or does not have enough stock';
      end if;

      if target_variant_id is not null then
        update public.product_variants
        set stock = stock - line_base_quantity
        where id = target_variant_id
          and product_id = target_product_id
          and store_id = target_store_id
          and is_active = true
          and stock >= line_base_quantity
        returning price_delta, sku, price, wholesale_price
        into variant_price_delta, variant_sku_value, variant_absolute_price, variant_wholesale_price;

        if not found then
          raise exception 'Variant was not found, is inactive, or does not have enough stock';
        end if;
        if configured_branch is not null then
          update public.branch_variant_inventory inventory_row
          set quantity = inventory_row.quantity - line_base_quantity,
              updated_at = now()
          where inventory_row.branch_id = configured_branch
            and inventory_row.variant_id = target_variant_id
            and inventory_row.quantity >= line_base_quantity;
          if not found then
            raise exception 'Variant does not have enough stock at this branch';
          end if;
        end if;
      end if;

      -- A product sale always inherits its product counter; a payload cannot move it across departments.
      target_counter_id := product_counter_id;
      if sale_customer_id is not null and line_unit_type <> 'pack' then
        select override_row.price into customer_override_price
        from public.customer_product_prices override_row
        where override_row.store_id = target_store_id
          and override_row.customer_id = sale_customer_id
          and override_row.product_id = target_product_id;
      end if;
      line_unit_price := case
        when line_unit_type = 'pack' then product_pack_price
        when customer_override_price is not null then customer_override_price
        when sale_price_tier = 'wholesale' and variant_wholesale_price is not null then variant_wholesale_price
        when sale_price_tier = 'wholesale' and product_wholesale_price is not null then product_wholesale_price
        when variant_absolute_price is not null then variant_absolute_price
        else product_unit_price + coalesce(variant_price_delta, 0)
      end;
      line_unit_cost := case when line_unit_type = 'pack'
        then product_unit_cost * product_pack_size else product_unit_cost end;

      insert into public.inventory_movements (
        store_id,
        product_id,
        variant_id,
        movement_type,
        quantity_change,
        quantity_after,
        reason
      )
      values (
        target_store_id,
        target_product_id,
        target_variant_id,
        'sale',
        -line_base_quantity,
        next_stock,
        'POS sale sync'
      );
    else
      if line_unit_price < 0 or line_unit_cost < 0 then
        raise exception 'Manual item prices cannot be negative';
      end if;

      if target_counter_id is not null and not exists (
        select 1 from public.counters
        where id = target_counter_id and store_id = target_store_id and is_active = true
      ) then
        raise exception 'Transaction counter does not belong to this store';
      end if;
    end if;

    insert into public.transaction_items (
      store_id,
      transaction_id,
      product_id,
      variant_id,
      counter_id,
      product_name,
      sku,
      unit_price,
      unit_cost,
      quantity,
      line_total,
      line_cost,
      gross_profit,
      batch_number,
      serial_number,
      warranty_months,
      unit_type,
      pack_size
    )
    values (
      target_store_id,
      inserted_transaction_id,
      target_product_id,
      target_variant_id,
      target_counter_id,
      case
        when target_product_id is not null then product_name_value
        else coalesce(nullif(btrim(line_item ->> 'productName'), ''), 'Item')
      end,
      case
        when target_product_id is not null then coalesce(variant_sku_value, product_sku_value)
        else line_item ->> 'sku'
      end,
      line_unit_price,
      line_unit_cost,
      line_quantity,
      line_unit_price * line_quantity,
      line_unit_cost * line_quantity,
      (line_unit_price * line_quantity) - (line_unit_cost * line_quantity),
      line_item ->> 'batchNumber',
      line_item ->> 'serialNumber',
      nullif(line_item ->> 'warrantyMonths', '')::integer,
      line_unit_type,
      case when line_unit_type = 'pack' then product_pack_size end
    );

    computed_subtotal := computed_subtotal + (line_unit_price * line_quantity);
    item_count := item_count + 1;
  end loop;

  -- Accept exactly two total identities, nothing in between:
  --   legacy:  total = computed subtotal - discount + tax (may be fractional,
  --            sent by frontends that predate whole-kyat rounding)
  --   rounded: total is a whole number of kyat equal to the nearest kyat of
  --            stated subtotal - discount + tax. The stated subtotal is used
  --            for the rounding target because it is the value the terminal
  --            rounded, and it is already pinned to the server-computed
  --            subtotal within 0.01 above, so this grants no extra slack
  --            beyond that existing tolerance at a .5 boundary.
  if item_count = 0
    or abs(stated_subtotal - computed_subtotal) > 0.01
    or stated_discount > computed_subtotal
    or not (
      abs(stated_total - (computed_subtotal - stated_discount + stated_tax)) <= 0.01
      or (
        stated_total = round(stated_total, 0)
        and abs(stated_total - round(stated_subtotal - stated_discount + stated_tax, 0)) <= 0.01
      )
    ) then
    raise exception 'Transaction totals do not match its items';
  end if;

  if stated_rounding_adjustment is not null
    and (
      abs(stated_rounding_adjustment) > 0.501
      or abs(
        (stated_subtotal - stated_discount + stated_tax + stated_rounding_adjustment)
        - stated_total
      ) > 0.01
    ) then
    raise exception 'Transaction rounding adjustment does not match its totals';
  end if;

  for payment_item in select * from jsonb_array_elements(transaction_payload -> 'payments')
  loop
    if coalesce(nullif(payment_item ->> 'amount', '')::numeric, -1) < 0 then
      raise exception 'Payment amount cannot be negative';
    end if;

    payment_total := payment_total + coalesce(nullif(payment_item ->> 'amount', '')::numeric, 0);

    insert into public.payments (
      store_id,
      transaction_id,
      method,
      amount,
      reference,
      status,
      metadata,
      paid_at
    )
    values (
      target_store_id,
      inserted_transaction_id,
      coalesce(payment_item ->> 'method', 'cash'),
      coalesce(nullif(payment_item ->> 'amount', '')::numeric, 0),
      payment_item ->> 'reference',
      'completed',
      jsonb_strip_nulls(jsonb_build_object(
        'receivedAmount', payment_item ->> 'receivedAmount',
        'changeAmount', payment_item ->> 'changeAmount'
      )),
      coalesce((transaction_payload ->> 'createdAt')::timestamptz, now())
    );
  end loop;

  if abs(payment_total - stated_total) > 0.01 then
    raise exception 'Payment total does not match the transaction total';
  end if;

  insert into public.offline_sync_events (
    store_id,
    local_id,
    event_type,
    payload,
    sync_status,
    processed_at
  )
  values (
    target_store_id,
    transaction_payload ->> 'localId',
    'transaction.completed',
    transaction_payload,
    'processed',
    now()
  )
  on conflict (store_id, local_id) do update
  set
    payload = excluded.payload,
    sync_status = excluded.sync_status,
    processed_at = excluded.processed_at,
    error_message = null;

  return inserted_transaction_id;
end;
$$;

revoke all on function public.record_offline_transaction_base(jsonb, text) from public, anon, authenticated;

-- Sale wrapper with pack-quantity FEFO/expiry guard (U4a body + pack factor).
create or replace function public.record_offline_transaction_branch_unscoped(
  transaction_payload jsonb,
  terminal_token text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  target_store_id uuid;
  payload_local_id text;
  existing_transaction_id uuid;
  verified_device_id uuid;
  verified_member_id uuid;
  verified_member_name text;
  verified_member_role text;
  verified_branch_id uuid;
  target_shift_id uuid;
  stated_discount numeric(14, 2);
  configured_tax_rate numeric(6, 4);
  recorded_subtotal numeric(14, 2);
  recorded_discount numeric(14, 2);
  recorded_tax numeric(14, 2);
  recorded_total numeric(14, 2);
  trusted_tax numeric(14, 2);
  trusted_total numeric(14, 2);
  trusted_rounded_total numeric(14, 2);
  recorded_rounding_adjustment numeric(14, 2);
  inserted_transaction_id uuid;
  discount_approval_id uuid;
  discount_approval_manager_id uuid;
  discount_approval_manager_name text;
  shift_status_value text;
  shift_closed_at_value timestamptz;
  is_late_shift_sync boolean := false;
  -- U3 expiry guard / FEFO
  sale_business_date date;
  expired_policy text;
  expiry_override_ids uuid[];
  expiry_overridden boolean := false;
  guard_row record;
  lot_row record;
  remaining_to_deplete numeric;
  -- U4a khaata credit tender
  credit_amount numeric := 0;
  credit_customer_id uuid;
  credit_customer_row public.customers%rowtype;
begin
  target_store_id := nullif(transaction_payload ->> 'storeId', '')::uuid;
  payload_local_id := nullif(btrim(coalesce(transaction_payload ->> 'localId', '')), '');

  if target_store_id is null then
    raise exception 'Transaction payload is missing storeId';
  end if;

  if terminal_token is null or btrim(terminal_token) = '' then
    raise exception 'Sales must be completed from a registered cashier terminal with an open cash shift';
  end if;

  select identity_row.device_id, identity_row.member_id, identity_row.member_name, identity_row.member_role, identity_row.branch_id
  into verified_device_id, verified_member_id, verified_member_name, verified_member_role, verified_branch_id
  from app.cashier_terminal_identity(target_store_id, terminal_token) identity_row;

  if verified_member_id is null then
    raise exception 'Cashier terminal session is invalid, expired, or does not belong to this shop';
  end if;

  -- Preserve idempotency after a shift has closed: an already-synced receipt
  -- returns its existing transaction instead of trying to write a duplicate.
  if payload_local_id is not null then
    select transaction_row.id
    into existing_transaction_id
    from public.transactions transaction_row
    where transaction_row.store_id = target_store_id
      and transaction_row.local_id = payload_local_id;

    if existing_transaction_id is not null then
      return existing_transaction_id;
    end if;
  end if;

  -- U4a khaata: a credit tender posts to the customer's ledger in this
  -- same transaction. Lock the customer row so two terminals cannot both
  -- spend the last of the limit; an offline sale that exceeds the limit
  -- by sync time is rejected with a clear error (dead-letter), never
  -- silently converted to cash.
  select coalesce(sum(coalesce(nullif(payment_entry ->> 'amount', '')::numeric, 0)), 0)
  into credit_amount
  from jsonb_array_elements(coalesce(transaction_payload -> 'payments', '[]'::jsonb)) as payment_entry
  where payment_entry ->> 'method' = 'credit';
  if credit_amount > 0 then
    if coalesce(transaction_payload ->> 'customerId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Credit sale needs a customer on the khaata';
    end if;
    credit_customer_id := (transaction_payload ->> 'customerId')::uuid;
    select * into credit_customer_row
    from public.customers customer_row
    where customer_row.id = credit_customer_id
      and customer_row.store_id = target_store_id
    for update;
    if credit_customer_row.id is null or not credit_customer_row.is_active then
      raise exception 'Credit customer was not found in this shop';
    end if;
    if not credit_customer_row.credit_enabled then
      raise exception 'Credit is not enabled for this customer';
    end if;
    if credit_customer_row.credit_balance + credit_amount > credit_customer_row.credit_limit + 0.005 then
      raise exception 'Credit limit exceeded for this customer';
    end if;
  end if;

  stated_discount := coalesce(nullif(transaction_payload #>> '{totals,discount}', '')::numeric, 0);
  if stated_discount < 0 then
    raise exception 'Transaction discount cannot be negative';
  end if;
  if verified_member_role <> 'manager' and stated_discount > 0 then
    -- U2 manager-PIN-in-place: a single-use approval minted by
    -- approve_terminal_discount for this store/terminal/cashier, covering
    -- at least this discount. The sale must have been created inside the
    -- approval window, so an offline sale queued in time still settles
    -- when it syncs late; the token is consumed below in this transaction.
    select approval_row.id, approval_row.manager_member_id, manager_row.name
    into discount_approval_id, discount_approval_manager_id, discount_approval_manager_name
    from public.discount_approvals approval_row
    join public.store_members manager_row
      on manager_row.id = approval_row.manager_member_id
    where approval_row.store_id = target_store_id
      and approval_row.device_id = verified_device_id
      and approval_row.cashier_member_id = verified_member_id
      and approval_row.token_hash = encode(
        extensions.digest(coalesce(transaction_payload ->> 'discountApprovalToken', ''), 'sha256'), 'hex')
      and approval_row.max_discount >= stated_discount
      and approval_row.used_at is null
      and coalesce(nullif(transaction_payload ->> 'createdAt', '')::timestamptz, now())
        between approval_row.created_at - interval '2 minutes' and approval_row.expires_at
    for update of approval_row;
    if discount_approval_id is null then
      raise exception 'Only a manager can approve a cashier discount';
    end if;
  end if;

  if coalesce(transaction_payload ->> 'cashShiftId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'An open cash shift is required before a cashier can complete a sale';
  end if;
  target_shift_id := (transaction_payload ->> 'cashShiftId')::uuid;

  -- S1 late-sync recovery: lock the shift row (close_cash_shift takes the
  -- same row lock) so a sale racing a shift close is serialized with it:
  -- either the sale lands first and the close's expected cash includes it,
  -- or the close lands first and the sale is accepted below as a flagged
  -- late sync. A queued offline sale whose shift has since closed (same
  -- store, terminal and cashier) is therefore recorded on its original
  -- shift instead of being rejected forever. The closed shift row itself
  -- is never mutated: expected_cash / counted_cash / variance stay exactly
  -- as counted at close, and the transaction carries late_shift_sync plus
  -- metadata so the owner can reconcile the difference. A shift belonging
  -- to another cashier, terminal or shop is still rejected with the same
  -- message as before. Idempotency dedupe above still runs first, so a
  -- retry of an already-recorded sale returns it regardless of shift state.
  select shift_row.status, shift_row.closed_at
  into shift_status_value, shift_closed_at_value
  from public.cash_shifts shift_row
  where shift_row.id = target_shift_id
    and shift_row.store_id = target_store_id
    and shift_row.device_id = verified_device_id
    and shift_row.member_id = verified_member_id
  for update;

  if shift_status_value is null then
    raise exception 'Cash shift is not open for this cashier and terminal';
  end if;

  is_late_shift_sync := shift_status_value = 'closed';

  select store.tax_rate
  into configured_tax_rate
  from public.stores store
  where store.id = target_store_id;

  if configured_tax_rate is null then
    raise exception 'Store checkout settings were not found';
  end if;


  -- U3 expiry guard: expired-lot units are not sellable. Untracked stock
  -- (received before lot tracking) and fresh lots always sell; only a
  -- product whose remaining units are all expired blocks, unless the shop
  -- policy is manager_override, the seller is a manager, and the payload
  -- names the product as explicitly overridden.
  sale_business_date := (coalesce(nullif(transaction_payload ->> 'createdAt', '')::timestamptz, now())
    at time zone 'Asia/Yangon')::date;
  select store_row.expired_sale_policy into expired_policy
  from public.stores store_row where store_row.id = target_store_id;
  select coalesce(array_agg(value::uuid), array[]::uuid[]) into expiry_override_ids
  from jsonb_array_elements_text(coalesce(transaction_payload -> 'expiryOverrideProductIds', '[]'::jsonb)) as value
  where value ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  for guard_row in
    select item.product_id,
      sum(item.quantity) as requested,
      coalesce((select inventory.quantity from public.branch_inventory inventory
        where inventory.branch_id = verified_branch_id
          and inventory.product_id = item.product_id), 0) as branch_stock,
      coalesce((select sum(lot.quantity) from public.stock_items lot
        where lot.store_id = target_store_id and lot.product_id = item.product_id
          and lot.branch_id = verified_branch_id
          and lot.quantity > 0 and lot.expiry_date is not null
          and lot.expiry_date < sale_business_date), 0) as expired_qty,
      coalesce((select sum(lot.quantity) from public.stock_items lot
        where lot.store_id = target_store_id and lot.product_id = item.product_id
          and lot.branch_id = verified_branch_id
          and lot.quantity > 0
          and (lot.expiry_date is null or lot.expiry_date >= sale_business_date)), 0) as fresh_lot_qty,
      coalesce((select sum(lot.quantity) from public.stock_items lot
        where lot.store_id = target_store_id and lot.product_id = item.product_id
          and lot.branch_id = verified_branch_id
          and lot.quantity > 0), 0) as lot_qty,
      (select product_row.name from public.products product_row
        where product_row.id = item.product_id) as product_name
    from (
      select (entry ->> 'productId')::uuid as product_id,
        sum(coalesce(nullif(entry ->> 'quantity', '')::numeric, 0) * case when entry ->> 'unitType' = 'pack' then coalesce(nullif(entry ->> 'packSize', '')::numeric, 1) else 1 end) as quantity
      from jsonb_array_elements(coalesce(transaction_payload -> 'items', '[]'::jsonb)) as entry
      where (entry ->> 'productId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      group by 1
    ) item
    group by item.product_id
  loop
    if guard_row.expired_qty > 0
      and guard_row.requested > greatest(guard_row.branch_stock - guard_row.lot_qty, 0) + guard_row.fresh_lot_qty then
      if expired_policy = 'manager_override'
        and verified_member_role = 'manager'
        and guard_row.product_id = any (expiry_override_ids) then
        expiry_overridden := true;
      else
        raise exception 'Expired stock cannot be sold: %', coalesce(guard_row.product_name, 'product');
      end if;
    end if;
  end loop;

  inserted_transaction_id := public.record_offline_transaction_base(transaction_payload, terminal_token);

  select transaction_row.subtotal, transaction_row.discount, transaction_row.tax, transaction_row.total,
    transaction_row.rounding_adjustment
  into recorded_subtotal, recorded_discount, recorded_tax, recorded_total,
    recorded_rounding_adjustment
  from public.transactions transaction_row
  where transaction_row.id = inserted_transaction_id
    and transaction_row.store_id = target_store_id;

  trusted_tax := round(greatest(0, recorded_subtotal - recorded_discount) * configured_tax_rate, 0);
  trusted_total := recorded_subtotal - recorded_discount + trusted_tax;
  -- Whole-kyat terminals round the final total to the nearest kyat; legacy
  -- terminals send the exact (possibly fractional) total. Accept exactly
  -- those two values against the server-recomputed tax, nothing between.
  trusted_rounded_total := round(trusted_total, 0);

  if abs(recorded_tax - trusted_tax) > 0.01
    or not (
      abs(recorded_total - trusted_total) <= 0.01
      or abs(recorded_total - trusted_rounded_total) <= 0.01
    ) then
    raise exception 'Transaction tax does not match this store checkout setting';
  end if;

  update public.transactions transaction_row
  set
    cash_shift_id = target_shift_id,
    member_id = verified_member_id,
    late_shift_sync = is_late_shift_sync,
    metadata = coalesce(transaction_row.metadata, '{}'::jsonb) || jsonb_build_object(
      'cashierName', verified_member_name,
      'cashierMemberId', verified_member_id,
      'cashShiftId', target_shift_id,
      'taxRate', configured_tax_rate,
      'roundingAdjustment', coalesce(recorded_rounding_adjustment, 0),
      'lateShiftSync', is_late_shift_sync,
      'shiftClosedAt', shift_closed_at_value,
      'discountApprovedByMemberId', discount_approval_manager_id,
      'discountApprovedByName', discount_approval_manager_name,
      'expiryOverridden', expiry_overridden,
      'syncedAt', now()
    )
  where transaction_row.id = inserted_transaction_id;

  if credit_amount > 0 then
    insert into public.customer_credit_ledger (
      store_id, branch_id, customer_id, transaction_id, member_id,
      entry_type, amount, balance_after, method, reference
    ) values (
      target_store_id, verified_branch_id, credit_customer_id,
      inserted_transaction_id, verified_member_id,
      'credit_sale', credit_amount,
      credit_customer_row.credit_balance + credit_amount, 'credit',
      transaction_payload ->> 'transactionNumber'
    )
    on conflict (transaction_id) where entry_type = 'credit_sale' do nothing;
    if found then
      update public.customers customer_row
      set credit_balance = credit_customer_row.credit_balance + credit_amount,
          updated_at = now()
      where customer_row.id = credit_customer_id;
      perform app.log_pos_audit(
        target_store_id, verified_branch_id, 'khaata_credit_sale', 'customer',
        credit_customer_id, credit_customer_row.name, null,
        jsonb_build_object('amount', credit_amount, 'transactionId', inserted_transaction_id,
          'balanceAfter', credit_customer_row.credit_balance + credit_amount)
      );
    end if;
  end if;

  if discount_approval_id is not null then
    update public.discount_approvals approval_row
    set used_at = now(),
        used_transaction_id = inserted_transaction_id,
        used_local_id = payload_local_id
    where approval_row.id = discount_approval_id;
  end if;


  -- U3 FEFO depletion: consume lots earliest-expiry first (undated last)
  -- and stamp the batch actually sold onto the transaction line.
  for guard_row in
    select item.product_id, item.quantity as requested
    from (
      select (entry ->> 'productId')::uuid as product_id,
        sum(coalesce(nullif(entry ->> 'quantity', '')::numeric, 0) * case when entry ->> 'unitType' = 'pack' then coalesce(nullif(entry ->> 'packSize', '')::numeric, 1) else 1 end) as quantity
      from jsonb_array_elements(coalesce(transaction_payload -> 'items', '[]'::jsonb)) as entry
      where (entry ->> 'productId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      group by 1
    ) item
  loop
    remaining_to_deplete := guard_row.requested;
    for lot_row in
      select lot.id, lot.quantity, lot.batch_number
      from public.stock_items lot
      where lot.store_id = target_store_id
        and lot.product_id = guard_row.product_id
        and lot.branch_id = verified_branch_id
        and lot.quantity > 0
      order by lot.expiry_date asc nulls last, lot.created_at asc, lot.id asc
      for update
    loop
      exit when remaining_to_deplete <= 0;
      update public.stock_items lot
      set quantity = greatest(lot.quantity - remaining_to_deplete, 0),
          status = case when lot.quantity - remaining_to_deplete <= 0 then 'sold' else lot.status end,
          updated_at = now()
      where lot.id = lot_row.id;
      if lot_row.batch_number is not null then
        update public.transaction_items item_row
        set batch_number = coalesce(item_row.batch_number, lot_row.batch_number)
        where item_row.transaction_id = inserted_transaction_id
          and item_row.product_id = guard_row.product_id
          and item_row.batch_number is null;
      end if;
      remaining_to_deplete := remaining_to_deplete - lot_row.quantity;
    end loop;
  end loop;
  if expiry_overridden then
    perform app.log_pos_audit(
      target_store_id,
      verified_branch_id,
      'expired_sale_override', 'transaction', inserted_transaction_id, verified_member_name, null,
      jsonb_build_object('managerMemberId', verified_member_id, 'productIds', to_jsonb(expiry_override_ids))
    );
  end if;

  perform app.allocate_transaction_discount(inserted_transaction_id);
  return inserted_transaction_id;
end;
$$;

revoke all on function public.record_offline_transaction_branch_unscoped(jsonb, text) from public, anon, authenticated;

-- Module updates with plan gating (U1 body + expanded modules + plan check).
create or replace function public.update_platform_client_modules(
  target_client_id uuid,
  module_keys text[]
)
returns text[]
language plpgsql
security definer
set search_path = public
as $$
declare
  client_row public.platform_clients%rowtype;
  supported text[] := array[
    'manual_sales', 'camera_scan', 'hardware_scan', 'counters', 'customers',
    'reports', 'multi_branch', 'browser_print', 'escpos_print',
    'expense_management', 'profit_loss_reports', 'open_orders',
    'business_calculator', 'business_targets',
    'variants', 'suppliers', 'khaata', 'wholesale'
  ];
  cleaned text[];
begin
  if not app.is_platform_admin() then
    raise exception 'Platform admin access is required';
  end if;
  if target_client_id is null then
    raise exception 'Client is required';
  end if;
  select array_agg(distinct module_key order by module_key) into cleaned
  from unnest(coalesce(module_keys, array[]::text[])) as module_key
  where module_key = any (supported);
  if cleaned is null or cardinality(cleaned) = 0 then
    raise exception 'At least one supported module is required';
  end if;

  select * into client_row
  from public.platform_clients client
  where client.id = target_client_id
  for update;
  if client_row.id is null then
    raise exception 'Client was not found';
  end if;
  if client_row.store_id is null then
    raise exception 'Client has no provisioned shop yet';
  end if;
  -- U4b plan gating: newly added modules must be in the client's plan.
  -- Modules a shop already has are grandfathered so a plan change never
  -- breaks an existing shop mid-flight; removing is always allowed.
  if exists (
    select 1 from unnest(cleaned) as requested(module_key)
    where not (requested.module_key = any (coalesce(client_row.modules, array[]::text[])))
      and not (requested.module_key = any (app.plan_modules(client_row.plan)))
  ) then
    raise exception 'Module is not included in the % plan', client_row.plan;
  end if;

  -- One transaction: a failure anywhere rolls back every step, so a shop
  -- can never be left with zero modules by a half-finished update.
  update public.platform_clients
  set modules = cleaned, updated_at = now()
  where id = target_client_id;

  delete from public.store_modules where store_id = client_row.store_id;
  insert into public.store_modules (store_id, module_key, is_enabled)
  select client_row.store_id, module_key, true
  from unnest(cleaned) as module_key;

  return cleaned;
end;
$$;

revoke all on function public.update_platform_client_modules(uuid, text[]) from public, anon;
grant execute on function public.update_platform_client_modules(uuid, text[]) to authenticated;
