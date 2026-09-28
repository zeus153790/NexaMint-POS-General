-- Production hardening for cashier authentication, idempotent sync, and stock integrity.

alter table public.platform_clients
  add column if not exists cashier_pin_hash text;

alter table public.platform_clients
  alter column cashier_pin drop not null,
  alter column cashier_pin drop default;

update public.platform_clients
set
  cashier_pin_hash = extensions.crypt(cashier_pin, extensions.gen_salt('bf', 10)),
  cashier_pin = null
where cashier_pin is not null
  and btrim(cashier_pin) <> ''
  and cashier_pin_hash is null;

update public.platform_clients
set cashier_pin = null
where cashier_pin is not null;

update public.stores
set settings = settings - 'cashier_pin'
where settings ? 'cashier_pin';

-- A terminal device secret is issued once by a shop owner. Cashier PIN attempts
-- require that secret, so a store UUID alone cannot be used to brute-force a PIN.
create table if not exists public.cashier_terminal_devices (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  label text not null default 'POS terminal',
  token_hash text not null,
  is_active boolean not null default true,
  failed_pin_attempts integer not null default 0,
  pin_locked_until timestamptz,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

alter table public.cashier_terminal_devices
  add column if not exists failed_pin_attempts integer not null default 0,
  add column if not exists pin_locked_until timestamptz;

create unique index if not exists idx_cashier_terminal_devices_store_token
  on public.cashier_terminal_devices (store_id, token_hash);

create table if not exists public.cashier_terminal_sessions (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  device_id uuid not null references public.cashier_terminal_devices(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create index if not exists idx_cashier_terminal_sessions_active
  on public.cashier_terminal_sessions (store_id, expires_at)
  where revoked_at is null;

create or replace function app.hash_platform_client_cashier_pin()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.cashier_pin is not null and btrim(new.cashier_pin) <> '' then
    if length(btrim(new.cashier_pin)) < 4 then
      raise exception 'Cashier PIN must have at least four characters';
    end if;

    new.cashier_pin_hash := extensions.crypt(new.cashier_pin, extensions.gen_salt('bf', 10));
  end if;

  new.cashier_pin := null;

  if new.cashier_pin_hash is null then
    raise exception 'A cashier PIN is required when provisioning a client';
  end if;

  return new;
end;
$$;

drop trigger if exists hash_platform_client_cashier_pin on public.platform_clients;
create trigger hash_platform_client_cashier_pin
before insert or update of cashier_pin on public.platform_clients
for each row
execute function app.hash_platform_client_cashier_pin();

create or replace function app.can_use_cashier_terminal(
  target_store_id uuid,
  terminal_token text
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.cashier_terminal_sessions session
    join public.cashier_terminal_devices device on device.id = session.device_id
    join public.platform_clients client on client.store_id = session.store_id
    where session.store_id = target_store_id
      and session.token_hash = encode(extensions.digest(coalesce(terminal_token, ''), 'sha256'), 'hex')
      and session.expires_at > now()
      and session.revoked_at is null
      and device.is_active = true
      and device.revoked_at is null
      and client.is_active = true
      and (client.trial_ends_at is null or client.trial_ends_at >= now())
  );
$$;

create or replace function public.register_cashier_terminal_device(
  target_store_id uuid,
  terminal_label text default 'POS terminal'
)
returns table (device_token text)
language plpgsql
security definer
set search_path = public
as $$
declare
  raw_token text;
begin
  if target_store_id is null or not app.can_access_store(target_store_id) then
    raise exception 'Store access denied';
  end if;

  raw_token := encode(extensions.gen_random_bytes(32), 'hex');
  insert into public.cashier_terminal_devices (store_id, label, token_hash)
  values (
    target_store_id,
    coalesce(nullif(btrim(terminal_label), ''), 'POS terminal'),
    encode(extensions.digest(raw_token, 'sha256'), 'hex')
  );

  return query select raw_token;
end;
$$;

create or replace function public.verify_cashier_pin(
  target_store_id uuid,
  supplied_pin text,
  terminal_device_token text
)
returns table (
  session_token text,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  stored_hash text;
  matching_device public.cashier_terminal_devices%rowtype;
  raw_token text;
  session_expiry timestamptz;
begin
  if target_store_id is null
    or supplied_pin is null
    or btrim(supplied_pin) = ''
    or terminal_device_token is null
    or btrim(terminal_device_token) = '' then
    return;
  end if;

  select device.*
  into matching_device
  from public.cashier_terminal_devices device
  where device.store_id = target_store_id
    and device.token_hash = encode(extensions.digest(terminal_device_token, 'sha256'), 'hex')
    and device.is_active = true
    and device.revoked_at is null
  limit 1
  for update;

  if matching_device.id is null then
    raise exception 'Terminal device is not registered for this shop';
  end if;

  if matching_device.pin_locked_until is not null and matching_device.pin_locked_until > now() then
    raise exception 'Cashier PIN is temporarily locked. Try again in a few minutes';
  end if;

  select cashier_pin_hash
  into stored_hash
  from public.platform_clients
  where store_id = target_store_id
    and is_active = true
    and (trial_ends_at is null or trial_ends_at >= now())
  limit 1;

  if stored_hash is null or extensions.crypt(supplied_pin, stored_hash) <> stored_hash then
    update public.cashier_terminal_devices
    set
      failed_pin_attempts = failed_pin_attempts + 1,
      pin_locked_until = case
        when failed_pin_attempts + 1 >= 5 then now() + interval '5 minutes'
        else null
      end
    where id = matching_device.id;
    return;
  end if;

  delete from public.cashier_terminal_sessions session
  where session.store_id = target_store_id
    and (session.expires_at <= now() or session.revoked_at is not null);

  raw_token := encode(extensions.gen_random_bytes(32), 'hex');
  session_expiry := now() + interval '12 hours';
  insert into public.cashier_terminal_sessions (store_id, device_id, token_hash, expires_at, last_used_at)
  values (
    target_store_id,
    matching_device.id,
    encode(extensions.digest(raw_token, 'sha256'), 'hex'),
    session_expiry,
    now()
  );

  update public.cashier_terminal_devices
  set
    last_used_at = now(),
    failed_pin_attempts = 0,
    pin_locked_until = null
  where id = matching_device.id;

  return query select raw_token, session_expiry;
end;
$$;

create or replace function public.get_terminal_catalog(
  target_store_id uuid,
  terminal_token text
)
returns table (
  id uuid,
  store_id uuid,
  counter_id uuid,
  name text,
  name_mm text,
  sku text,
  barcode text,
  qr_code text,
  price numeric,
  cost numeric,
  stock numeric,
  low_stock_threshold numeric,
  tracking_modes text[],
  custom_fields jsonb
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_use_cashier_terminal(target_store_id, terminal_token) then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;

  update public.cashier_terminal_sessions session
  set last_used_at = now()
  where session.store_id = target_store_id
    and session.token_hash = encode(extensions.digest(terminal_token, 'sha256'), 'hex')
    and session.revoked_at is null;

  return query
  select
    product.id,
    product.store_id,
    product.counter_id,
    product.name,
    product.name_mm,
    product.sku,
    product.barcode,
    product.qr_code,
    product.price,
    0::numeric,
    product.stock,
    product.low_stock_threshold,
    product.tracking_modes,
    product.custom_fields
  from public.products product
  where product.store_id = target_store_id
    and product.is_active = true
  order by product.created_at desc;
end;
$$;

create or replace function public.get_current_platform_client()
returns table (
  id uuid,
  auth_user_id uuid,
  store_id uuid,
  business_name text,
  owner_name text,
  owner_email text,
  plan text,
  preset_id text,
  modules text[],
  monthly_price numeric,
  setup_fee numeric,
  trial_ends_at timestamptz,
  is_active boolean,
  notes text,
  created_at timestamptz,
  updated_at timestamptz
)
language sql
security definer
set search_path = public
as $$
  select
    client.id,
    client.auth_user_id,
    client.store_id,
    client.business_name,
    client.owner_name,
    client.owner_email,
    client.plan,
    client.preset_id,
    client.modules,
    client.monthly_price,
    client.setup_fee,
    client.trial_ends_at,
    client.is_active,
    client.notes,
    client.created_at,
    client.updated_at
  from public.platform_clients client
  where client.auth_user_id = (select auth.uid())
  limit 1;
$$;

create or replace function public.record_inventory_movement(movement_payload jsonb)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  target_store_id uuid;
  target_product_id uuid;
  target_variant_id uuid;
  target_movement_id uuid;
  quantity_delta numeric;
  next_quantity numeric;
  mapped_type text;
  existing_store_id uuid;
begin
  target_store_id := nullif(movement_payload ->> 'storeId', '')::uuid;
  target_product_id := nullif(movement_payload ->> 'productId', '')::uuid;
  target_variant_id := case
    when movement_payload ->> 'variantId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then (movement_payload ->> 'variantId')::uuid
    else null
  end;
  target_movement_id := case
    when movement_payload ->> 'id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then (movement_payload ->> 'id')::uuid
    else gen_random_uuid()
  end;
  quantity_delta := coalesce(nullif(movement_payload ->> 'quantityChange', '')::numeric, 0);

  if target_store_id is null or target_product_id is null then
    raise exception 'Movement payload is missing storeId or productId';
  end if;

  if quantity_delta = 0 then
    raise exception 'Movement quantity cannot be zero';
  end if;

  if not app.can_access_store(target_store_id) then
    raise exception 'Store access denied';
  end if;

  select store_id, quantity_after
  into existing_store_id, next_quantity
  from public.inventory_movements
  where id = target_movement_id;

  if found then
    if existing_store_id <> target_store_id then
      raise exception 'Movement id belongs to another store';
    end if;
    return next_quantity;
  end if;

  mapped_type := case coalesce(movement_payload ->> 'movementType', 'adjustment')
    when 'receive' then 'purchase'
    when 'sale' then 'sale'
    when 'return' then 'return'
    else 'adjustment'
  end;

  update public.products
  set
    stock = stock + quantity_delta,
    updated_at = now()
  where id = target_product_id
    and store_id = target_store_id
    and stock + quantity_delta >= 0
  returning stock into next_quantity;

  if next_quantity is null then
    raise exception 'Product was not found or stock cannot become negative';
  end if;

  if target_variant_id is not null then
    update public.product_variants
    set stock = stock + quantity_delta
    where id = target_variant_id
      and product_id = target_product_id
      and store_id = target_store_id
      and stock + quantity_delta >= 0;

    if not found then
      raise exception 'Variant was not found or stock cannot become negative';
    end if;
  end if;

  insert into public.inventory_movements (
    id,
    store_id,
    product_id,
    variant_id,
    movement_type,
    quantity_change,
    quantity_after,
    reason
  )
  values (
    target_movement_id,
    target_store_id,
    target_product_id,
    target_variant_id,
    mapped_type,
    quantity_delta,
    next_quantity,
    movement_payload ->> 'reason'
  );

  return next_quantity;
end;
$$;

create or replace function public.create_product_with_opening_stock(product_payload jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  target_store_id uuid;
  target_product_id uuid;
  target_counter_id uuid;
  opening_stock numeric;
  tracking_values text[];
  existing_store_id uuid;
  incoming_sku text;
  incoming_barcode text;
  incoming_qr_code text;
begin
  target_store_id := nullif(product_payload ->> 'storeId', '')::uuid;
  target_product_id := nullif(product_payload ->> 'id', '')::uuid;
  target_counter_id := case
    when product_payload ->> 'counterId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then (product_payload ->> 'counterId')::uuid
    else null
  end;
  opening_stock := coalesce(nullif(product_payload ->> 'stock', '')::numeric, 0);
  incoming_sku := btrim(coalesce(product_payload ->> 'sku', ''));
  incoming_barcode := nullif(btrim(coalesce(product_payload ->> 'barcode', '')), '');
  incoming_qr_code := nullif(btrim(coalesce(product_payload ->> 'qrCode', '')), '');
  tracking_values := coalesce(
    array(select jsonb_array_elements_text(coalesce(product_payload -> 'trackingModes', '[]'::jsonb))),
    array['simple']::text[]
  );

  if target_store_id is null or target_product_id is null then
    raise exception 'Product payload is missing storeId or id';
  end if;

  if btrim(coalesce(product_payload ->> 'name', '')) = '' or incoming_sku = '' then
    raise exception 'Product name and SKU are required';
  end if;

  if opening_stock < 0
    or coalesce(nullif(product_payload ->> 'price', '')::numeric, 0) < 0
    or coalesce(nullif(product_payload ->> 'cost', '')::numeric, 0) < 0 then
    raise exception 'Product stock, price, and cost cannot be negative';
  end if;

  if not app.can_access_store(target_store_id) then
    raise exception 'Store access denied';
  end if;

  if target_counter_id is not null and not exists (
    select 1 from public.counters where id = target_counter_id and store_id = target_store_id and is_active = true
  ) then
    raise exception 'Counter does not belong to this store';
  end if;

  select store_id
  into existing_store_id
  from public.products
  where id = target_product_id;

  if found then
    if existing_store_id <> target_store_id then
      raise exception 'Product id belongs to another store';
    end if;
    return target_product_id;
  end if;

  if exists (
    select 1
    from public.products product
    where product.store_id = target_store_id
      and lower(product.sku) = lower(incoming_sku)
  ) then
    raise exception 'A product with this SKU already exists in this store';
  end if;

  if exists (
    select 1
    from public.products product
    where product.store_id = target_store_id
      and (
        lower(product.barcode) = lower(incoming_sku)
        or lower(product.qr_code) = lower(incoming_sku)
        or (incoming_barcode is not null and (lower(product.sku) = lower(incoming_barcode) or lower(product.barcode) = lower(incoming_barcode) or lower(product.qr_code) = lower(incoming_barcode)))
        or (incoming_qr_code is not null and (lower(product.sku) = lower(incoming_qr_code) or lower(product.barcode) = lower(incoming_qr_code) or lower(product.qr_code) = lower(incoming_qr_code)))
      )
    union all
    select 1
    from public.product_variants variant
    where variant.store_id = target_store_id
      and (
        lower(variant.sku) = lower(incoming_sku)
        or lower(variant.barcode) = lower(incoming_sku)
        or (incoming_barcode is not null and (lower(variant.sku) = lower(incoming_barcode) or lower(variant.barcode) = lower(incoming_barcode)))
        or (incoming_qr_code is not null and (lower(variant.sku) = lower(incoming_qr_code) or lower(variant.barcode) = lower(incoming_qr_code)))
      )
  ) then
    raise exception 'SKU, barcode, or QR code already belongs to another item in this store';
  end if;

  insert into public.products (
    id,
    store_id,
    counter_id,
    name,
    name_mm,
    sku,
    barcode,
    qr_code,
    price,
    cost,
    stock,
    low_stock_threshold,
    tracking_modes,
    custom_fields
  )
  values (
    target_product_id,
    target_store_id,
    target_counter_id,
    btrim(product_payload ->> 'name'),
    nullif(btrim(coalesce(product_payload ->> 'nameMm', '')), ''),
    incoming_sku,
    incoming_barcode,
    incoming_qr_code,
    coalesce(nullif(product_payload ->> 'price', '')::numeric, 0),
    coalesce(nullif(product_payload ->> 'cost', '')::numeric, 0),
    opening_stock,
    greatest(0, coalesce(nullif(product_payload ->> 'lowStockThreshold', '')::numeric, 0)),
    case when cardinality(tracking_values) > 0 then tracking_values else array['simple']::text[] end,
    jsonb_build_object(
      'color', coalesce(product_payload ->> 'color', '#0f766e'),
      'category', coalesce(nullif(btrim(product_payload ->> 'category'), ''), 'General')
    )
  );

  if opening_stock > 0 then
    insert into public.inventory_movements (
      store_id,
      product_id,
      movement_type,
      quantity_change,
      quantity_after,
      reason
    )
    values (
      target_store_id,
      target_product_id,
      'purchase',
      opening_stock,
      opening_stock,
      'Opening stock'
    );
  end if;

  return target_product_id;
end;
$$;

-- Catalogue edits deliberately omit stock. Quantity changes must pass through
-- record_inventory_movement so every adjustment has an auditable reason.
create or replace function public.update_product_catalog(product_payload jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  target_store_id uuid;
  target_product_id uuid;
  target_counter_id uuid;
  incoming_sku text;
  incoming_barcode text;
  incoming_qr_code text;
  tracking_values text[];
begin
  target_store_id := nullif(product_payload ->> 'storeId', '')::uuid;
  target_product_id := nullif(product_payload ->> 'id', '')::uuid;
  target_counter_id := case
    when product_payload ->> 'counterId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then (product_payload ->> 'counterId')::uuid
    else null
  end;
  incoming_sku := btrim(coalesce(product_payload ->> 'sku', ''));
  incoming_barcode := nullif(btrim(coalesce(product_payload ->> 'barcode', '')), '');
  incoming_qr_code := nullif(btrim(coalesce(product_payload ->> 'qrCode', '')), '');
  tracking_values := coalesce(
    array(select jsonb_array_elements_text(coalesce(product_payload -> 'trackingModes', '[]'::jsonb))),
    array['simple']::text[]
  );

  if target_store_id is null or target_product_id is null then
    raise exception 'Product payload is missing storeId or id';
  end if;

  if btrim(coalesce(product_payload ->> 'name', '')) = '' or incoming_sku = '' then
    raise exception 'Product name and SKU are required';
  end if;

  if coalesce(nullif(product_payload ->> 'price', '')::numeric, 0) < 0
    or coalesce(nullif(product_payload ->> 'cost', '')::numeric, 0) < 0
    or coalesce(nullif(product_payload ->> 'lowStockThreshold', '')::numeric, 0) < 0 then
    raise exception 'Product price, cost, and low-stock threshold cannot be negative';
  end if;

  if exists (
    select 1
    from unnest(tracking_values) as tracking_mode
    where tracking_mode not in ('simple', 'variant', 'batch', 'expiry', 'serial', 'warranty')
  ) then
    raise exception 'Product tracking mode is invalid';
  end if;

  if not app.can_access_store(target_store_id) then
    raise exception 'Store access denied';
  end if;

  if target_counter_id is not null and not exists (
    select 1
    from public.counters
    where id = target_counter_id
      and store_id = target_store_id
      and is_active = true
  ) then
    raise exception 'Counter does not belong to this store';
  end if;

  if not exists (
    select 1
    from public.products product
    where product.id = target_product_id
      and product.store_id = target_store_id
  ) then
    raise exception 'Product was not found in this store';
  end if;

  if exists (
    select 1
    from public.products product
    where product.store_id = target_store_id
      and product.id <> target_product_id
      and (
        lower(product.sku) = lower(incoming_sku)
        or lower(product.barcode) = lower(incoming_sku)
        or lower(product.qr_code) = lower(incoming_sku)
        or (
          incoming_barcode is not null
          and (
            lower(product.sku) = lower(incoming_barcode)
            or lower(product.barcode) = lower(incoming_barcode)
            or lower(product.qr_code) = lower(incoming_barcode)
          )
        )
        or (
          incoming_qr_code is not null
          and (
            lower(product.sku) = lower(incoming_qr_code)
            or lower(product.barcode) = lower(incoming_qr_code)
            or lower(product.qr_code) = lower(incoming_qr_code)
          )
        )
      )
    union all
    select 1
    from public.product_variants variant
    where variant.store_id = target_store_id
      and (
        lower(variant.sku) = lower(incoming_sku)
        or lower(variant.barcode) = lower(incoming_sku)
        or (
          incoming_barcode is not null
          and (
            lower(variant.sku) = lower(incoming_barcode)
            or lower(variant.barcode) = lower(incoming_barcode)
          )
        )
        or (
          incoming_qr_code is not null
          and (
            lower(variant.sku) = lower(incoming_qr_code)
            or lower(variant.barcode) = lower(incoming_qr_code)
          )
        )
      )
  ) then
    raise exception 'SKU, barcode, or QR code already belongs to another item in this store';
  end if;

  update public.products
  set
    counter_id = target_counter_id,
    name = btrim(product_payload ->> 'name'),
    name_mm = nullif(btrim(coalesce(product_payload ->> 'nameMm', '')), ''),
    sku = incoming_sku,
    barcode = incoming_barcode,
    qr_code = incoming_qr_code,
    price = coalesce(nullif(product_payload ->> 'price', '')::numeric, 0),
    cost = coalesce(nullif(product_payload ->> 'cost', '')::numeric, 0),
    low_stock_threshold = greatest(0, coalesce(nullif(product_payload ->> 'lowStockThreshold', '')::numeric, 0)),
    tracking_modes = case when cardinality(tracking_values) > 0 then tracking_values else array['simple']::text[] end,
    custom_fields = coalesce(custom_fields, '{}'::jsonb) || jsonb_build_object(
      'color', coalesce(product_payload ->> 'color', '#0f766e'),
      'category', coalesce(nullif(btrim(product_payload ->> 'category'), ''), 'General')
    ),
    updated_at = now()
  where id = target_product_id
    and store_id = target_store_id;

  return target_product_id;
end;
$$;

-- Replace the legacy one-argument RPC so PostgREST exposes one unambiguous
-- endpoint. The optional terminal token permits a restricted cashier session
-- while preserving owner-authenticated syncs.
drop function if exists public.record_offline_transaction(jsonb);

create or replace function public.record_offline_transaction(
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
  computed_subtotal numeric := 0;
  payment_total numeric := 0;
  item_count integer := 0;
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

  stated_subtotal := coalesce(nullif(transaction_payload #>> '{totals,subtotal}', '')::numeric, 0);
  stated_discount := coalesce(nullif(transaction_payload #>> '{totals,discount}', '')::numeric, 0);
  stated_tax := coalesce(nullif(transaction_payload #>> '{totals,tax}', '')::numeric, 0);
  stated_total := coalesce(nullif(transaction_payload #>> '{totals,total}', '')::numeric, 0);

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
    jsonb_build_object(
      'storeName', transaction_payload ->> 'storeName',
      'cashierName', transaction_payload ->> 'cashierName',
      'source', 'offline_queue'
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

  for line_item in select * from jsonb_array_elements(transaction_payload -> 'items')
  loop
    variant_price_delta := null;
    variant_sku_value := null;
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
      update public.products
      set
        stock = stock - line_quantity,
        updated_at = now()
      where id = target_product_id
        and store_id = target_store_id
        and is_active = true
        and stock >= line_quantity
      returning stock, counter_id, price, cost, name, sku
      into next_stock, product_counter_id, product_unit_price, product_unit_cost, product_name_value, product_sku_value;

      if next_stock is null then
        raise exception 'Product was not found, is inactive, or does not have enough stock';
      end if;

      if target_variant_id is not null then
        update public.product_variants
        set stock = stock - line_quantity
        where id = target_variant_id
          and product_id = target_product_id
          and store_id = target_store_id
          and is_active = true
          and stock >= line_quantity
        returning price_delta, sku into variant_price_delta, variant_sku_value;

        if not found then
          raise exception 'Variant was not found, is inactive, or does not have enough stock';
        end if;
      end if;

      -- A product sale always inherits its product counter; a payload cannot move it across departments.
      target_counter_id := product_counter_id;
      line_unit_price := product_unit_price + coalesce(variant_price_delta, 0);
      line_unit_cost := product_unit_cost;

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
        -line_quantity,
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
      warranty_months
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
      nullif(line_item ->> 'warrantyMonths', '')::integer
    );

    computed_subtotal := computed_subtotal + (line_unit_price * line_quantity);
    item_count := item_count + 1;
  end loop;

  if item_count = 0
    or abs(stated_subtotal - computed_subtotal) > 0.01
    or stated_discount > computed_subtotal
    or abs(stated_total - (computed_subtotal - stated_discount + stated_tax)) > 0.01 then
    raise exception 'Transaction totals do not match its items';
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

  if not app.can_access_store(target_store_id) then
    raise exception 'Store access denied';
  end if;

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

revoke execute on function app.hash_platform_client_cashier_pin() from public;
revoke execute on function app.can_use_cashier_terminal(uuid, text) from public;
revoke execute on function public.register_cashier_terminal_device(uuid, text) from public;
revoke execute on function public.verify_cashier_pin(uuid, text, text) from public;
revoke execute on function public.get_terminal_catalog(uuid, text) from public;
revoke execute on function public.get_current_platform_client() from public;
revoke execute on function public.record_inventory_movement(jsonb) from public;
revoke execute on function public.create_product_with_opening_stock(jsonb) from public;
revoke execute on function public.update_product_catalog(jsonb) from public;
revoke execute on function public.record_offline_transaction(jsonb, text) from public;
revoke execute on function public.retire_store_counter(uuid, uuid, uuid) from public;

grant execute on function public.register_cashier_terminal_device(uuid, text) to authenticated;
grant execute on function public.verify_cashier_pin(uuid, text, text) to anon, authenticated;
grant execute on function public.get_terminal_catalog(uuid, text) to anon, authenticated;
grant execute on function public.get_current_platform_client() to authenticated;
grant execute on function public.record_inventory_movement(jsonb) to authenticated;
grant execute on function public.create_product_with_opening_stock(jsonb) to authenticated;
grant execute on function public.update_product_catalog(jsonb) to authenticated;
grant execute on function public.record_offline_transaction(jsonb, text) to anon, authenticated;
grant execute on function public.retire_store_counter(uuid, uuid, uuid) to authenticated;

-- Sales and stock writes must go through the checked RPCs above. Reads remain tenant-scoped by RLS.
revoke insert, update, delete on public.products from authenticated;
revoke insert, update, delete on public.product_variants from authenticated;
revoke insert, update, delete on public.inventory_movements from authenticated;
revoke insert, update, delete on public.transactions from authenticated;
revoke insert, update, delete on public.transaction_items from authenticated;
revoke insert, update, delete on public.payments from authenticated;
revoke insert, update, delete on public.offline_sync_events from authenticated;

-- Device and session secrets are available only through security-definer RPCs.
alter table public.cashier_terminal_devices enable row level security;
alter table public.cashier_terminal_sessions enable row level security;
revoke all on table public.cashier_terminal_devices from anon, authenticated;
revoke all on table public.cashier_terminal_sessions from anon, authenticated;

drop policy if exists "store owners read own platform client" on public.platform_clients;
