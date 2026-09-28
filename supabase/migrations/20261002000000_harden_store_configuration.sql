-- Only ship workflows that have a complete retail path today. This guards the
-- database as well as the UI, so an old preset or a direct API call cannot
-- provision incomplete modules to a paying shop.

delete from public.store_modules
where module_key not in (
  'manual_sales',
  'camera_scan',
  'hardware_scan',
  'counters',
  'reports',
  'browser_print',
  'escpos_print'
);

update public.platform_clients client
set
  modules = coalesce(
    nullif(
      array(
        select supported.module_key
        from (
          select item.module_key, min(item.position) as position
          from unnest(coalesce(client.modules, '{}'::text[])) with ordinality as item(module_key, position)
          where item.module_key = any (
            array[
              'manual_sales',
              'camera_scan',
              'hardware_scan',
              'counters',
              'reports',
              'browser_print',
              'escpos_print'
            ]::text[]
          )
          group by item.module_key
        ) supported
        order by supported.position
      ),
      '{}'::text[]
    ),
    array['manual_sales', 'browser_print']::text[]
  ),
  updated_at = now();

insert into public.shop_presets (
  id,
  name,
  description,
  default_modules,
  default_counters,
  default_tracking_modes
)
values
  (
    'general-retail',
    'General Retail',
    'Flexible setup for mixed local shops.',
    array['manual_sales','camera_scan','hardware_scan','counters','reports','browser_print','escpos_print'],
    '[{"name":"Food Counter","accent":"#16a34a"},{"name":"Medicine Counter","accent":"#0ea5e9"},{"name":"Clothing Counter","accent":"#d946ef"},{"name":"Accessories Counter","accent":"#f59e0b"},{"name":"Tools Counter","accent":"#64748b"},{"name":"Cosmetics Counter","accent":"#ec4899"}]'::jsonb,
    array['simple']
  ),
  (
    'clothes',
    'Clothes Shop',
    'Barcode, counter, and simple-stock workflow for apparel shops.',
    array['manual_sales','camera_scan','hardware_scan','counters','reports','browser_print','escpos_print'],
    '[{"name":"Menswear","accent":"#2563eb"},{"name":"Womenswear","accent":"#db2777"},{"name":"Kidswear","accent":"#f97316"},{"name":"Accessories","accent":"#f59e0b"}]'::jsonb,
    array['simple']
  ),
  (
    'mini-mart',
    'Mini Mart',
    'Fast barcode sales, counters, and low-stock alerts.',
    array['manual_sales','camera_scan','hardware_scan','counters','reports','browser_print','escpos_print'],
    '[{"name":"Food","accent":"#16a34a"},{"name":"Drinks","accent":"#0ea5e9"},{"name":"Household","accent":"#64748b"},{"name":"Personal Care","accent":"#ec4899"}]'::jsonb,
    array['simple']
  ),
  (
    'car-accessories',
    'Car Accessories',
    'Part-number, barcode, counter, and simple-stock setup.',
    array['manual_sales','camera_scan','hardware_scan','counters','reports','browser_print','escpos_print'],
    '[{"name":"Parts","accent":"#f59e0b"},{"name":"Oil & Fluids","accent":"#0f766e"},{"name":"Electronics","accent":"#7c3aed"},{"name":"Tools","accent":"#64748b"}]'::jsonb,
    array['simple']
  ),
  (
    'pharmacy',
    'Pharmacy / Medicine',
    'Medicine counters, barcode sales, and audit-friendly stock.',
    array['manual_sales','camera_scan','hardware_scan','counters','reports','browser_print','escpos_print'],
    '[{"name":"Medicine","accent":"#0ea5e9"},{"name":"Supplements","accent":"#22c55e"},{"name":"Baby Care","accent":"#f97316"},{"name":"Devices","accent":"#64748b"}]'::jsonb,
    array['simple']
  ),
  (
    'cosmetics',
    'Cosmetics',
    'Counters, barcode sales, and inventory controls for cosmetics.',
    array['manual_sales','camera_scan','hardware_scan','counters','reports','browser_print','escpos_print'],
    '[{"name":"Skincare","accent":"#ec4899"},{"name":"Makeup","accent":"#d946ef"},{"name":"Haircare","accent":"#0ea5e9"}]'::jsonb,
    array['simple']
  ),
  (
    'electronics',
    'Electronics',
    'Barcode, counter, and simple-stock controls for electronics.',
    array['manual_sales','camera_scan','hardware_scan','counters','reports','browser_print','escpos_print'],
    '[{"name":"Phones","accent":"#2563eb"},{"name":"Accessories","accent":"#f59e0b"},{"name":"Repairs","accent":"#64748b"}]'::jsonb,
    array['simple']
  ),
  (
    'grocery',
    'Grocery',
    'Fast barcode sales and simple stock controls for everyday grocery items.',
    array['manual_sales','camera_scan','hardware_scan','counters','reports','browser_print','escpos_print'],
    '[{"name":"Produce","accent":"#16a34a"},{"name":"Pantry","accent":"#f59e0b"},{"name":"Frozen","accent":"#0ea5e9"},{"name":"Household","accent":"#64748b"}]'::jsonb,
    array['simple']
  ),
  (
    'bookstore',
    'Bookstore',
    'A catalog and counter layout for books, stationery, and gifts.',
    array['manual_sales','camera_scan','hardware_scan','counters','reports','browser_print','escpos_print'],
    '[{"name":"Books","accent":"#2563eb"},{"name":"Stationery","accent":"#d946ef"},{"name":"Gifts","accent":"#f59e0b"}]'::jsonb,
    array['simple']
  ),
  (
    'hardware-tools',
    'Hardware / Tools',
    'Barcode, counter, and simple-stock setup for hardware and tool shops.',
    array['manual_sales','camera_scan','hardware_scan','counters','reports','browser_print','escpos_print'],
    '[{"name":"Tools","accent":"#64748b"},{"name":"Electrical","accent":"#f59e0b"},{"name":"Plumbing","accent":"#0ea5e9"},{"name":"Paint","accent":"#d946ef"}]'::jsonb,
    array['simple']
  ),
  (
    'custom',
    'Custom Shop',
    'Start with the verified core package and customize it later.',
    array['manual_sales','camera_scan','hardware_scan','counters','reports','browser_print','escpos_print'],
    '[{"name":"Food Counter","accent":"#16a34a"},{"name":"Medicine Counter","accent":"#0ea5e9"},{"name":"Clothing Counter","accent":"#d946ef"},{"name":"Accessories Counter","accent":"#f59e0b"},{"name":"Tools Counter","accent":"#64748b"},{"name":"Cosmetics Counter","accent":"#ec4899"}]'::jsonb,
    array['simple']
  )
on conflict (id) do update
set
  name = excluded.name,
  description = excluded.description,
  default_modules = excluded.default_modules,
  default_counters = excluded.default_counters,
  default_tracking_modes = excluded.default_tracking_modes;

alter table public.store_modules
  drop constraint if exists store_modules_supported_module_key;

alter table public.store_modules
  add constraint store_modules_supported_module_key
  check (module_key in (
    'manual_sales',
    'camera_scan',
    'hardware_scan',
    'counters',
    'reports',
    'browser_print',
    'escpos_print'
  ));

alter table public.platform_clients
  drop constraint if exists platform_clients_supported_modules;

alter table public.platform_clients
  add constraint platform_clients_supported_modules
  check (
    cardinality(modules) > 0
    and modules <@ array[
      'manual_sales',
      'camera_scan',
      'hardware_scan',
      'counters',
      'reports',
      'browser_print',
      'escpos_print'
    ]::text[]
  );

alter table public.shop_presets
  drop constraint if exists shop_presets_supported_defaults;

alter table public.shop_presets
  add constraint shop_presets_supported_defaults
  check (
    cardinality(default_modules) > 0
    and default_modules <@ array[
      'manual_sales',
      'camera_scan',
      'hardware_scan',
      'counters',
      'reports',
      'browser_print',
      'escpos_print'
    ]::text[]
    and default_tracking_modes = array['simple']::text[]
  );

-- Store configuration is owner-controlled through checked RPCs. Direct table
-- writes would let any authenticated member bypass PIN hashing or tenant checks.
drop policy if exists "authenticated users can create owned stores" on public.stores;
drop policy if exists "owners and members can update stores" on public.stores;

revoke insert, update, delete on public.stores from authenticated;
revoke insert, update, delete on public.store_members from authenticated;
revoke insert, update, delete on public.counters from authenticated;
revoke insert, update, delete on public.categories from authenticated;
revoke insert, update, delete on public.stock_items from authenticated;
revoke insert, update, delete on public.printer_settings from authenticated;

create or replace function public.save_store_counter(
  target_store_id uuid,
  target_counter_id uuid,
  counter_name text,
  counter_accent text default '#0f766e'
)
returns table (
  id uuid,
  store_id uuid,
  name text,
  accent text,
  sort_order integer,
  is_active boolean
)
language plpgsql
security definer
set search_path = public
as $$
declare
  normalized_name text := nullif(btrim(coalesce(counter_name, '')), '');
  normalized_accent text := lower(nullif(btrim(coalesce(counter_accent, '')), ''));
  existing_counter public.counters%rowtype;
  saved_counter public.counters%rowtype;
  next_sort_order integer;
begin
  if target_store_id is null or target_counter_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can change counters';
  end if;

  -- Counter names and sort order are scoped to one shop. Serializing writes for
  -- that shop prevents two browser tabs from creating the same active name.
  perform pg_advisory_xact_lock(hashtext(target_store_id::text));

  if normalized_name is null then
    raise exception 'Counter name is required';
  end if;

  if length(normalized_name) > 80 then
    raise exception 'Counter name can be at most 80 characters';
  end if;

  normalized_accent := coalesce(normalized_accent, '#0f766e');
  if normalized_accent !~ '^#[0-9a-f]{6}$' then
    raise exception 'Counter color must be a six-digit hex value';
  end if;

  select counter_row.*
  into existing_counter
  from public.counters counter_row
  where counter_row.id = target_counter_id;

  if existing_counter.id is not null and existing_counter.store_id <> target_store_id then
    raise exception 'Counter does not belong to this shop';
  end if;

  if existing_counter.id is not null and not existing_counter.is_active then
    raise exception 'A retired counter cannot be edited. Create a new counter instead';
  end if;

  if exists (
    select 1
    from public.counters counter_row
    where counter_row.store_id = target_store_id
      and counter_row.id is distinct from target_counter_id
      and counter_row.is_active = true
      and lower(counter_row.name) = lower(normalized_name)
  ) then
    raise exception 'A counter with this name already exists in this shop';
  end if;

  if existing_counter.id is null then
    select coalesce(max(counter_row.sort_order) + 1, 0)
    into next_sort_order
    from public.counters counter_row
    where counter_row.store_id = target_store_id;

    insert into public.counters (id, store_id, name, accent, sort_order, is_active)
    values (target_counter_id, target_store_id, normalized_name, normalized_accent, next_sort_order, true)
    returning * into saved_counter;
  else
    update public.counters counter_row
    set name = normalized_name, accent = normalized_accent
    where counter_row.id = target_counter_id
      and counter_row.store_id = target_store_id
    returning * into saved_counter;
  end if;

  return query
  select
    saved_counter.id,
    saved_counter.store_id,
    saved_counter.name,
    saved_counter.accent,
    saved_counter.sort_order,
    saved_counter.is_active;
end;
$$;

create or replace function public.retire_store_counter(
  target_store_id uuid,
  target_counter_id uuid,
  fallback_counter_id uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or target_counter_id is null or fallback_counter_id is null then
    raise exception 'Store, counter, and fallback counter are required';
  end if;

  if target_counter_id = fallback_counter_id then
    raise exception 'Choose a different fallback counter';
  end if;

  if not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can retire counters';
  end if;

  -- Keep reassignment and retirement atomic with other counter changes for this shop.
  perform pg_advisory_xact_lock(hashtext(target_store_id::text));

  if not exists (
    select 1 from public.counters
    where id = target_counter_id and store_id = target_store_id and is_active = true
  ) then
    raise exception 'Counter was not found for this store';
  end if;

  if not exists (
    select 1 from public.counters
    where id = fallback_counter_id and store_id = target_store_id and is_active = true
  ) then
    raise exception 'Fallback counter was not found for this store';
  end if;

  update public.products
  set counter_id = fallback_counter_id, updated_at = now()
  where store_id = target_store_id and counter_id = target_counter_id;

  update public.categories
  set counter_id = fallback_counter_id
  where store_id = target_store_id and counter_id = target_counter_id;

  update public.counters
  set is_active = false
  where id = target_counter_id and store_id = target_store_id;
end;
$$;

revoke all on function public.save_store_counter(uuid, uuid, text, text) from public;
revoke all on function public.retire_store_counter(uuid, uuid, uuid) from public;
grant execute on function public.save_store_counter(uuid, uuid, text, text) to authenticated;
grant execute on function public.retire_store_counter(uuid, uuid, uuid) to authenticated;
