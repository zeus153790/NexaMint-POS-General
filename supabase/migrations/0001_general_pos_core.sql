create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

create schema if not exists app;

create table if not exists public.stores (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  phone text,
  address text,
  currency text not null default 'MMK',
  timezone text not null default 'Asia/Yangon',
  tax_rate numeric(6, 4) not null default 0,
  settings jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.store_members (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  role text not null check (role in ('owner', 'manager', 'cashier')),
  pin_code_hash text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (store_id, user_id)
);

create table if not exists public.shop_presets (
  id text primary key,
  name text not null,
  description text not null,
  default_modules text[] not null,
  default_counters jsonb not null default '[]'::jsonb,
  default_tracking_modes text[] not null default array['simple']::text[],
  created_at timestamptz not null default now()
);

create table if not exists public.platform_clients (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid references auth.users(id) on delete set null,
  store_id uuid references public.stores(id) on delete set null,
  business_name text not null,
  owner_name text not null default '',
  owner_email text not null,
  cashier_pin text not null default '1234',
  plan text not null default 'starter' check (plan in ('starter', 'growth', 'pro', 'enterprise')),
  preset_id text references public.shop_presets(id),
  modules text[] not null default array['manual_sales','browser_print']::text[],
  monthly_price numeric(14, 2) not null default 0,
  setup_fee numeric(14, 2) not null default 0,
  trial_ends_at timestamptz,
  is_active boolean not null default true,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_email)
);

alter table public.platform_clients
  add column if not exists auth_user_id uuid references auth.users(id) on delete set null;

alter table public.platform_clients
  add column if not exists cashier_pin text not null default '1234';

create table if not exists public.store_preset_settings (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  preset_id text references public.shop_presets(id),
  settings jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id)
);

create table if not exists public.store_modules (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  module_key text not null,
  is_enabled boolean not null default true,
  config jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, module_key)
);

create table if not exists public.counters (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  name text not null,
  accent text not null default '#0f766e',
  sort_order integer not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.categories (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  counter_id uuid references public.counters(id) on delete set null,
  name text not null,
  sort_order integer not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  counter_id uuid references public.counters(id) on delete set null,
  category_id uuid references public.categories(id) on delete set null,
  name text not null,
  name_mm text,
  sku text not null,
  barcode text,
  qr_code text,
  price numeric(14, 2) not null check (price >= 0),
  cost numeric(14, 2) not null default 0 check (cost >= 0),
  stock numeric(14, 3) not null default 0,
  low_stock_threshold numeric(14, 3) not null default 0,
  tracking_modes text[] not null default array['simple']::text[],
  image_url text,
  is_active boolean not null default true,
  custom_fields jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, sku)
);

create table if not exists public.product_variants (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  label text not null,
  sku text not null,
  barcode text,
  price_delta numeric(14, 2) not null default 0,
  stock numeric(14, 3) not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (store_id, sku)
);

create table if not exists public.stock_items (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  variant_id uuid references public.product_variants(id) on delete cascade,
  batch_number text,
  expiry_date date,
  serial_number text,
  warranty_months integer,
  quantity numeric(14, 3) not null default 0,
  status text not null default 'available' check (status in ('available', 'sold', 'returned', 'damaged', 'expired')),
  created_at timestamptz not null default now()
);

create table if not exists public.inventory_movements (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  variant_id uuid references public.product_variants(id) on delete set null,
  stock_item_id uuid references public.stock_items(id) on delete set null,
  member_id uuid references public.store_members(id) on delete set null,
  movement_type text not null check (movement_type in ('sale', 'purchase', 'adjustment', 'return', 'transfer')),
  quantity_change numeric(14, 3) not null,
  quantity_after numeric(14, 3) not null,
  reason text,
  created_at timestamptz not null default now()
);

create table if not exists public.transactions (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  member_id uuid references public.store_members(id) on delete set null,
  local_id text,
  transaction_number text not null,
  status text not null default 'completed' check (status in ('pending', 'completed', 'voided', 'refunded')),
  subtotal numeric(14, 2) not null default 0,
  discount numeric(14, 2) not null default 0,
  tax numeric(14, 2) not null default 0,
  total numeric(14, 2) not null default 0,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (store_id, transaction_number),
  unique (store_id, local_id)
);

create table if not exists public.transaction_items (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  transaction_id uuid not null references public.transactions(id) on delete cascade,
  product_id uuid references public.products(id) on delete set null,
  variant_id uuid references public.product_variants(id) on delete set null,
  counter_id uuid references public.counters(id) on delete set null,
  product_name text not null,
  sku text,
  unit_price numeric(14, 2) not null default 0,
  quantity numeric(14, 3) not null default 1,
  line_total numeric(14, 2) not null default 0,
  batch_number text,
  serial_number text,
  warranty_months integer,
  created_at timestamptz not null default now()
);

create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  transaction_id uuid not null references public.transactions(id) on delete cascade,
  method text not null check (method in ('cash', 'kbzpay', 'wavepay', 'bank_transfer', 'split')),
  amount numeric(14, 2) not null default 0,
  reference text,
  status text not null default 'completed' check (status in ('pending', 'completed', 'failed')),
  metadata jsonb not null default '{}'::jsonb,
  paid_at timestamptz not null default now()
);

create table if not exists public.printer_settings (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  device_label text not null,
  printer_type text not null check (printer_type in ('browser', 'escpos_usb', 'escpos_serial')),
  paper_width text not null default '80mm' check (paper_width in ('58mm', '80mm')),
  footer_message text not null default 'Thank you. Please come again.',
  config jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.offline_sync_events (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  local_id text not null,
  event_type text not null,
  payload jsonb not null,
  sync_status text not null default 'received' check (sync_status in ('received', 'processed', 'failed')),
  error_message text,
  created_at timestamptz not null default now(),
  processed_at timestamptz,
  unique (store_id, local_id)
);

insert into public.shop_presets (id, name, description, default_modules, default_counters, default_tracking_modes)
values
  (
    'general-retail',
    'General Retail',
    'Flexible setup for mixed local shops.',
    array['manual_sales','camera_scan','hardware_scan','companion_scanner','counters','browser_print','escpos_print','reports','variants','batch_expiry','serial_warranty'],
    '[{"name":"Food Counter","accent":"#16a34a"},{"name":"Medicine Counter","accent":"#0ea5e9"},{"name":"Clothing Counter","accent":"#d946ef"},{"name":"Accessories Counter","accent":"#f59e0b"}]'::jsonb,
    array['simple','variant','batch','expiry','serial','warranty']
  ),
  (
    'mini-mart',
    'Mini Mart',
    'Fast barcode sales with batch, expiry, and stock alerts.',
    array['manual_sales','camera_scan','hardware_scan','companion_scanner','counters','browser_print','escpos_print','reports','batch_expiry','promotions','suppliers','loyalty'],
    '[{"name":"Food","accent":"#16a34a"},{"name":"Drinks","accent":"#0ea5e9"},{"name":"Household","accent":"#64748b"},{"name":"Personal Care","accent":"#ec4899"}]'::jsonb,
    array['simple','batch','expiry']
  ),
  (
    'car-accessories',
    'Car Accessories',
    'Serial, warranty, model, and part-number friendly setup.',
    array['manual_sales','camera_scan','hardware_scan','companion_scanner','counters','browser_print','escpos_print','reports','serial_warranty','suppliers','multi_branch'],
    '[{"name":"Parts","accent":"#f59e0b"},{"name":"Oil & Fluids","accent":"#0f766e"},{"name":"Electronics","accent":"#7c3aed"},{"name":"Tools","accent":"#64748b"}]'::jsonb,
    array['simple','serial','warranty']
  )
on conflict (id) do update
set
  name = excluded.name,
  description = excluded.description,
  default_modules = excluded.default_modules,
  default_counters = excluded.default_counters,
  default_tracking_modes = excluded.default_tracking_modes;

create index if not exists idx_store_members_store_user on public.store_members (store_id, user_id);
create index if not exists idx_platform_clients_auth_user on public.platform_clients (auth_user_id);
create index if not exists idx_platform_clients_status on public.platform_clients (is_active, trial_ends_at);
create index if not exists idx_products_store_counter on public.products (store_id, counter_id);
create index if not exists idx_products_codes on public.products (store_id, sku, barcode, qr_code);
create index if not exists idx_stock_items_tracking on public.stock_items (store_id, product_id, batch_number, expiry_date, serial_number);
create index if not exists idx_transactions_store_created on public.transactions (store_id, created_at desc);
create index if not exists idx_transaction_items_counter on public.transaction_items (store_id, counter_id);
create index if not exists idx_offline_sync_events_store_status on public.offline_sync_events (store_id, sync_status, created_at);

create or replace function app.can_access_store(target_store_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((auth.jwt() -> 'app_metadata' ->> 'role') = 'super_admin', false)
  or (
    (
      exists (
        select 1
        from public.stores store
        where store.id = target_store_id
          and store.owner_user_id = (select auth.uid())
      )
      or exists (
        select 1
        from public.store_members member
        where member.store_id = target_store_id
          and member.user_id = (select auth.uid())
          and member.is_active = true
      )
    )
    and exists (
      select 1
      from public.platform_clients client
      where client.store_id = target_store_id
        and client.is_active = true
        and (client.trial_ends_at is null or client.trial_ends_at >= now())
    )
  );
$$;

create or replace function app.is_platform_admin()
returns boolean
language sql
stable
security invoker
as $$
  select coalesce((auth.jwt() -> 'app_metadata' ->> 'role') = 'super_admin', false);
$$;

create or replace function public.record_offline_transaction(transaction_payload jsonb)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  target_store_id uuid;
  inserted_transaction_id uuid;
  line_item jsonb;
  payment_item jsonb;
begin
  target_store_id := nullif(transaction_payload ->> 'storeId', '')::uuid;

  if target_store_id is null then
    raise exception 'Transaction payload is missing storeId';
  end if;

  if not app.can_access_store(target_store_id) then
    raise exception 'Store access denied';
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
    metadata,
    created_at
  )
  values (
    target_store_id,
    transaction_payload ->> 'localId',
    transaction_payload ->> 'transactionNumber',
    'completed',
    coalesce((transaction_payload #>> '{totals,subtotal}')::numeric, 0),
    coalesce((transaction_payload #>> '{totals,discount}')::numeric, 0),
    coalesce((transaction_payload #>> '{totals,tax}')::numeric, 0),
    coalesce((transaction_payload #>> '{totals,total}')::numeric, 0),
    jsonb_build_object(
      'storeName', transaction_payload ->> 'storeName',
      'cashierName', transaction_payload ->> 'cashierName',
      'source', 'offline_queue'
    ),
    coalesce((transaction_payload ->> 'createdAt')::timestamptz, now())
  )
  on conflict (store_id, local_id) do update
  set
    status = excluded.status,
    subtotal = excluded.subtotal,
    discount = excluded.discount,
    tax = excluded.tax,
    total = excluded.total,
    metadata = excluded.metadata
  returning id into inserted_transaction_id;

  delete from public.transaction_items
  where store_id = target_store_id
    and transaction_id = inserted_transaction_id;

  for line_item in select * from jsonb_array_elements(coalesce(transaction_payload -> 'items', '[]'::jsonb))
  loop
    insert into public.transaction_items (
      store_id,
      transaction_id,
      product_id,
      counter_id,
      product_name,
      sku,
      unit_price,
      quantity,
      line_total,
      batch_number,
      serial_number,
      warranty_months
    )
    values (
      target_store_id,
      inserted_transaction_id,
      case
        when line_item ->> 'productId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (line_item ->> 'productId')::uuid
        else null
      end,
      case
        when line_item ->> 'counterId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (line_item ->> 'counterId')::uuid
        else null
      end,
      coalesce(line_item ->> 'productName', 'Item'),
      line_item ->> 'sku',
      coalesce((line_item ->> 'unitPrice')::numeric, 0),
      coalesce((line_item ->> 'quantity')::numeric, 1),
      coalesce((line_item ->> 'unitPrice')::numeric, 0) * coalesce((line_item ->> 'quantity')::numeric, 1),
      line_item ->> 'batchNumber',
      line_item ->> 'serialNumber',
      nullif(line_item ->> 'warrantyMonths', '')::integer
    );
  end loop;

  delete from public.payments
  where store_id = target_store_id
    and transaction_id = inserted_transaction_id;

  for payment_item in select * from jsonb_array_elements(coalesce(transaction_payload -> 'payments', '[]'::jsonb))
  loop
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
      coalesce((payment_item ->> 'amount')::numeric, 0),
      payment_item ->> 'reference',
      'completed',
      '{}'::jsonb,
      coalesce((transaction_payload ->> 'createdAt')::timestamptz, now())
    );
  end loop;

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

grant usage on schema public to anon, authenticated;
grant usage on schema app to authenticated;
revoke execute on function app.can_access_store(uuid) from public;
revoke execute on function app.is_platform_admin() from public;
revoke execute on function public.record_offline_transaction(jsonb) from public;
grant execute on function app.can_access_store(uuid) to authenticated;
grant execute on function app.is_platform_admin() to authenticated;
grant execute on function public.record_offline_transaction(jsonb) to authenticated;

grant usage, select on all sequences in schema public to authenticated;

grant select on public.shop_presets to anon, authenticated;
grant select, insert, update, delete on
  public.platform_clients,
  public.stores,
  public.store_members,
  public.store_preset_settings,
  public.store_modules,
  public.counters,
  public.categories,
  public.products,
  public.product_variants,
  public.stock_items,
  public.inventory_movements,
  public.transactions,
  public.transaction_items,
  public.payments,
  public.printer_settings,
  public.offline_sync_events
to authenticated;

alter table public.stores enable row level security;
alter table public.platform_clients enable row level security;
alter table public.store_members enable row level security;
alter table public.shop_presets enable row level security;
alter table public.store_preset_settings enable row level security;
alter table public.store_modules enable row level security;
alter table public.counters enable row level security;
alter table public.categories enable row level security;
alter table public.products enable row level security;
alter table public.product_variants enable row level security;
alter table public.stock_items enable row level security;
alter table public.inventory_movements enable row level security;
alter table public.transactions enable row level security;
alter table public.transaction_items enable row level security;
alter table public.payments enable row level security;
alter table public.printer_settings enable row level security;
alter table public.offline_sync_events enable row level security;

drop policy if exists "presets are readable" on public.shop_presets;
drop policy if exists "platform admins manage clients" on public.platform_clients;
drop policy if exists "store owners read own platform client" on public.platform_clients;
drop policy if exists "owners and members can read stores" on public.stores;
drop policy if exists "authenticated users can create owned stores" on public.stores;
drop policy if exists "owners and members can update stores" on public.stores;
drop policy if exists "members are store scoped" on public.store_members;
drop policy if exists "store owners can manage members" on public.store_members;
drop policy if exists "store scoped preset settings" on public.store_preset_settings;
drop policy if exists "store scoped modules" on public.store_modules;
drop policy if exists "store scoped preset settings are readable" on public.store_preset_settings;
drop policy if exists "platform admins manage preset settings" on public.store_preset_settings;
drop policy if exists "store scoped modules are readable" on public.store_modules;
drop policy if exists "platform admins manage modules" on public.store_modules;
drop policy if exists "store scoped counters" on public.counters;
drop policy if exists "store scoped categories" on public.categories;
drop policy if exists "store scoped products" on public.products;
drop policy if exists "store scoped variants" on public.product_variants;
drop policy if exists "store scoped stock items" on public.stock_items;
drop policy if exists "store scoped inventory movements" on public.inventory_movements;
drop policy if exists "store scoped transactions" on public.transactions;
drop policy if exists "store scoped transaction items" on public.transaction_items;
drop policy if exists "store scoped payments" on public.payments;
drop policy if exists "store scoped printer settings" on public.printer_settings;
drop policy if exists "store scoped offline sync events" on public.offline_sync_events;

create policy "presets are readable" on public.shop_presets
for select
to anon, authenticated
using (true);

create policy "platform admins manage clients" on public.platform_clients
for all
to authenticated
using (app.is_platform_admin())
with check (app.is_platform_admin());

create policy "store owners read own platform client" on public.platform_clients
for select
to authenticated
using (
  auth_user_id = (select auth.uid())
  or app.can_access_store(store_id)
);

create policy "owners and members can read stores" on public.stores
for select
to authenticated
using (app.can_access_store(id));

create policy "authenticated users can create owned stores" on public.stores
for insert
to authenticated
with check (owner_user_id = (select auth.uid()));

create policy "owners and members can update stores" on public.stores
for update
to authenticated
using (app.can_access_store(id))
with check (app.can_access_store(id));

create policy "members are store scoped" on public.store_members
for select
to authenticated
using (app.can_access_store(store_id));

create policy "store owners can manage members" on public.store_members
for all
to authenticated
using (
  exists (
    select 1 from public.stores store
    where store.id = store_members.store_id
      and store.owner_user_id = (select auth.uid())
  )
)
with check (
  exists (
    select 1 from public.stores store
    where store.id = store_members.store_id
      and store.owner_user_id = (select auth.uid())
  )
);

create policy "store scoped preset settings are readable" on public.store_preset_settings
for select
to authenticated
using (app.can_access_store(store_id));

create policy "platform admins manage preset settings" on public.store_preset_settings
for all
to authenticated
using (app.is_platform_admin())
with check (app.is_platform_admin());

create policy "store scoped modules are readable" on public.store_modules
for select
to authenticated
using (app.can_access_store(store_id));

create policy "platform admins manage modules" on public.store_modules
for all
to authenticated
using (app.is_platform_admin())
with check (app.is_platform_admin());

create policy "store scoped counters" on public.counters
for all
to authenticated
using (app.can_access_store(store_id))
with check (app.can_access_store(store_id));

create policy "store scoped categories" on public.categories
for all
to authenticated
using (app.can_access_store(store_id))
with check (app.can_access_store(store_id));

create policy "store scoped products" on public.products
for all
to authenticated
using (app.can_access_store(store_id))
with check (app.can_access_store(store_id));

create policy "store scoped variants" on public.product_variants
for all
to authenticated
using (app.can_access_store(store_id))
with check (app.can_access_store(store_id));

create policy "store scoped stock items" on public.stock_items
for all
to authenticated
using (app.can_access_store(store_id))
with check (app.can_access_store(store_id));

create policy "store scoped inventory movements" on public.inventory_movements
for all
to authenticated
using (app.can_access_store(store_id))
with check (app.can_access_store(store_id));

create policy "store scoped transactions" on public.transactions
for all
to authenticated
using (app.can_access_store(store_id))
with check (app.can_access_store(store_id));

create policy "store scoped transaction items" on public.transaction_items
for all
to authenticated
using (app.can_access_store(store_id))
with check (app.can_access_store(store_id));

create policy "store scoped payments" on public.payments
for all
to authenticated
using (app.can_access_store(store_id))
with check (app.can_access_store(store_id));

create policy "store scoped printer settings" on public.printer_settings
for all
to authenticated
using (app.can_access_store(store_id))
with check (app.can_access_store(store_id));

create policy "store scoped offline sync events" on public.offline_sync_events
for all
to authenticated
using (app.can_access_store(store_id))
with check (app.can_access_store(store_id));
