-- Customer directory and receipt attribution.
--
-- Customer contacts belong to one shop only. Owners manage full records through
-- owner-only RPCs, while a registered cashier terminal can request a minimal
-- active-customer lookup for receipt attribution. No customer directory table
-- is exposed directly to browser clients.

alter table public.store_modules
  drop constraint if exists store_modules_supported_module_key;

alter table public.store_modules
  add constraint store_modules_supported_module_key
  check (module_key in (
    'manual_sales',
    'camera_scan',
    'hardware_scan',
    'counters',
    'customers',
    'reports',
    'browser_print',
    'escpos_print',
    'multi_branch'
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
      'customers',
      'reports',
      'browser_print',
      'escpos_print',
      'multi_branch'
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
      'customers',
      'reports',
      'browser_print',
      'escpos_print',
      'multi_branch'
    ]::text[]
    and default_tracking_modes = array['simple']::text[]
  );

-- New shop provisioning starts with customer receipts available. Existing shops
-- stay unchanged until the platform admin enables the licensed module.
update public.shop_presets
set default_modules = array_append(default_modules, 'customers')
where not ('customers' = any(default_modules));

create table if not exists public.customers (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 120),
  phone text,
  email text,
  address text,
  note text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_customers_store_active_name
  on public.customers (store_id, is_active, lower(name), created_at desc);

create index if not exists idx_customers_store_phone
  on public.customers (store_id, phone)
  where phone is not null and btrim(phone) <> '';

alter table public.transactions
  add column if not exists customer_id uuid references public.customers(id) on delete restrict;

create index if not exists idx_transactions_store_customer_created
  on public.transactions (store_id, customer_id, created_at desc)
  where customer_id is not null;

-- The outer checkout wrapper also checks this scope, but the trigger keeps the
-- invariant true for every future transaction writer as well.
create or replace function app.assert_transaction_customer_scope()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.customer_id is null then
    return new;
  end if;

  if not exists (
    select 1
    from public.customers customer_row
    where customer_row.id = new.customer_id
      and customer_row.store_id = new.store_id
  ) then
    raise exception 'Customer does not belong to this shop';
  end if;

  return new;
end;
$$;

drop trigger if exists assert_transaction_customer_scope on public.transactions;
create trigger assert_transaction_customer_scope
before insert or update of store_id, customer_id on public.transactions
for each row
execute function app.assert_transaction_customer_scope();

alter table public.customers enable row level security;
revoke all on table public.customers from public, anon, authenticated;

create or replace function public.list_store_customers(
  target_store_id uuid,
  search_query text default null,
  include_inactive boolean default false
)
returns table (
  id uuid,
  store_id uuid,
  name text,
  phone text,
  email text,
  address text,
  note text,
  is_active boolean,
  transaction_count bigint,
  total_spent numeric,
  last_purchase_at timestamptz,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  normalized_search text := nullif(lower(btrim(coalesce(search_query, ''))), '');
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Customer access denied';
  end if;

  return query
  select
    customer_row.id,
    customer_row.store_id,
    customer_row.name,
    customer_row.phone,
    customer_row.email,
    customer_row.address,
    customer_row.note,
    customer_row.is_active,
    count(transaction_row.id) filter (
      where transaction_row.status = 'completed'
        and coalesce(transaction_row.metadata ->> 'source', '') <> 'return'
    )::bigint,
    coalesce(sum(transaction_row.total) filter (where transaction_row.status = 'completed'), 0)::numeric,
    max(transaction_row.created_at) filter (
      where transaction_row.status = 'completed'
        and coalesce(transaction_row.metadata ->> 'source', '') <> 'return'
    ),
    customer_row.created_at,
    customer_row.updated_at
  from public.customers customer_row
  left join public.transactions transaction_row
    on transaction_row.customer_id = customer_row.id
    and transaction_row.store_id = target_store_id
  where customer_row.store_id = target_store_id
    and (coalesce(include_inactive, false) or customer_row.is_active)
    and (
      normalized_search is null
      or lower(customer_row.name) like '%' || normalized_search || '%'
      or lower(coalesce(customer_row.phone, '')) like '%' || normalized_search || '%'
      or lower(coalesce(customer_row.email, '')) like '%' || normalized_search || '%'
    )
  group by customer_row.id
  order by customer_row.is_active desc, lower(customer_row.name), customer_row.created_at desc
  limit 250;
end;
$$;

create or replace function public.save_store_customer(
  target_store_id uuid,
  target_customer_id uuid,
  customer_name text,
  customer_phone text default null,
  customer_email text default null,
  customer_address text default null,
  customer_note text default null,
  customer_is_active boolean default true
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  normalized_name text := nullif(btrim(coalesce(customer_name, '')), '');
  normalized_phone text := nullif(btrim(coalesce(customer_phone, '')), '');
  normalized_email text := nullif(btrim(coalesce(customer_email, '')), '');
  normalized_address text := nullif(btrim(coalesce(customer_address, '')), '');
  normalized_note text := nullif(btrim(coalesce(customer_note, '')), '');
  saved_customer_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can manage customers';
  end if;
  if not app.store_has_module(target_store_id, 'customers') then
    raise exception 'Customer directory is not enabled for this shop';
  end if;
  if normalized_name is null or length(normalized_name) > 120 then
    raise exception 'Customer name is required and must be 120 characters or fewer';
  end if;
  if normalized_phone is not null and length(normalized_phone) > 60 then
    raise exception 'Customer phone must be 60 characters or fewer';
  end if;
  if normalized_email is not null and length(normalized_email) > 255 then
    raise exception 'Customer email must be 255 characters or fewer';
  end if;
  if normalized_address is not null and length(normalized_address) > 500 then
    raise exception 'Customer address must be 500 characters or fewer';
  end if;
  if normalized_note is not null and length(normalized_note) > 1000 then
    raise exception 'Customer note must be 1000 characters or fewer';
  end if;

  if target_customer_id is null then
    insert into public.customers (
      store_id, name, phone, email, address, note, is_active
    )
    values (
      target_store_id,
      normalized_name,
      normalized_phone,
      normalized_email,
      normalized_address,
      normalized_note,
      coalesce(customer_is_active, true)
    )
    returning id into saved_customer_id;
  else
    update public.customers
    set
      name = normalized_name,
      phone = normalized_phone,
      email = normalized_email,
      address = normalized_address,
      note = normalized_note,
      is_active = coalesce(customer_is_active, true),
      updated_at = now()
    where id = target_customer_id
      and store_id = target_store_id
    returning id into saved_customer_id;

    if saved_customer_id is null then
      raise exception 'Customer was not found in this shop';
    end if;
  end if;

  return saved_customer_id;
end;
$$;

create or replace function public.retire_store_customer(
  target_store_id uuid,
  target_customer_id uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can retire customers';
  end if;

  update public.customers
  set is_active = false, updated_at = now()
  where id = target_customer_id
    and store_id = target_store_id;

  if not found then
    raise exception 'Customer was not found in this shop';
  end if;
end;
$$;

create or replace function public.list_store_customer_purchases(
  target_store_id uuid,
  target_customer_id uuid,
  row_limit integer default 50
)
returns table (
  id uuid,
  transaction_number text,
  branch_name text,
  total numeric,
  status text,
  transaction_type text,
  payment_method text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  safe_limit integer := greatest(1, least(coalesce(row_limit, 50), 100));
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Customer purchase history access denied';
  end if;
  if not exists (
    select 1
    from public.customers customer_row
    where customer_row.id = target_customer_id
      and customer_row.store_id = target_store_id
  ) then
    raise exception 'Customer was not found in this shop';
  end if;

  return query
  select
    transaction_row.id,
    transaction_row.transaction_number,
    branch_row.name,
    transaction_row.total,
    transaction_row.status,
    case when coalesce(transaction_row.metadata ->> 'source', '') = 'return' then 'return' else 'sale' end,
    coalesce(payment_summary.methods, ''),
    transaction_row.created_at
  from public.transactions transaction_row
  left join public.branches branch_row on branch_row.id = transaction_row.branch_id
  left join lateral (
    select string_agg(payment_method_row.method, ', ' order by payment_method_row.method) as methods
    from (
      select distinct payment_row.method
      from public.payments payment_row
      where payment_row.transaction_id = transaction_row.id
        and payment_row.store_id = target_store_id
        and payment_row.status = 'completed'
    ) payment_method_row
  ) payment_summary on true
  where transaction_row.store_id = target_store_id
    and transaction_row.customer_id = target_customer_id
    and transaction_row.status = 'completed'
  order by transaction_row.created_at desc
  limit safe_limit;
end;
$$;

create or replace function public.list_terminal_customers(
  target_store_id uuid,
  terminal_token text,
  search_query text default null
)
returns table (
  id uuid,
  name text,
  phone text
)
language plpgsql
security definer
set search_path = public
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
  select customer_row.id, customer_row.name, customer_row.phone
  from public.customers customer_row
  where customer_row.store_id = target_store_id
    and customer_row.is_active = true
    and (
      normalized_search is null
      or lower(customer_row.name) like '%' || normalized_search || '%'
      or lower(coalesce(customer_row.phone, '')) like '%' || normalized_search || '%'
    )
  order by lower(customer_row.name), customer_row.created_at desc
  limit 50;
end;
$$;

-- Preserve the wallet, shift, payment-account, and branch checks from the
-- current checkout routine. This outer layer only verifies customer scope and
-- records an immutable customer snapshot for the printed receipt.
do $$
begin
  if to_regprocedure('public.record_offline_transaction_customer_attribution_base(jsonb,text)') is null
    and to_regprocedure('public.record_offline_transaction(jsonb,text)') is not null then
    alter function public.record_offline_transaction(jsonb, text)
      rename to record_offline_transaction_customer_attribution_base;
  end if;

  if to_regprocedure('public.process_pos_return_customer_attribution_base(uuid,uuid,jsonb,text,text,text)') is null
    and to_regprocedure('public.process_pos_return(uuid,uuid,jsonb,text,text,text)') is not null then
    alter function public.process_pos_return(uuid, uuid, jsonb, text, text, text)
      rename to process_pos_return_customer_attribution_base;
  end if;
end;
$$;

create function public.record_offline_transaction(
  transaction_payload jsonb,
  terminal_token text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  sanitized_payload jsonb := coalesce(transaction_payload, '{}'::jsonb) - 'customerId' - 'customerName' - 'customerPhone';
  target_store_id uuid := nullif(sanitized_payload ->> 'storeId', '')::uuid;
  raw_customer_id text := nullif(btrim(coalesce(transaction_payload ->> 'customerId', '')), '');
  requested_customer_id uuid;
  verified_customer public.customers%rowtype;
  existing_transaction_id uuid;
  existing_customer_id uuid;
  saved_transaction_id uuid;
  saved_customer_id uuid;
begin
  if target_store_id is null then
    raise exception 'Transaction payload is missing storeId';
  end if;

  if raw_customer_id is not null then
    if raw_customer_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Customer id is invalid';
    end if;
    requested_customer_id := raw_customer_id::uuid;

    select * into verified_customer
    from public.customers customer_row
    where customer_row.id = requested_customer_id
      and customer_row.store_id = target_store_id;

    if verified_customer.id is null then
      raise exception 'Customer does not belong to this shop';
    end if;
  end if;

  select transaction_row.id, transaction_row.customer_id
  into existing_transaction_id, existing_customer_id
  from public.transactions transaction_row
  where transaction_row.store_id = target_store_id
    and transaction_row.local_id = nullif(sanitized_payload ->> 'localId', '')
  limit 1;

  if existing_transaction_id is not null
    and existing_customer_id is distinct from requested_customer_id then
    raise exception 'Saved receipt customer cannot be changed by a sync retry';
  end if;

  saved_transaction_id := public.record_offline_transaction_customer_attribution_base(sanitized_payload, terminal_token);

  select transaction_row.customer_id
  into saved_customer_id
  from public.transactions transaction_row
  where transaction_row.id = saved_transaction_id
    and transaction_row.store_id = target_store_id
  for update;

  if saved_transaction_id is null then
    raise exception 'Checkout did not create a transaction';
  end if;

  if saved_customer_id is distinct from requested_customer_id then
    if saved_customer_id is not null or existing_transaction_id is not null then
      raise exception 'Saved receipt customer cannot be changed by a sync retry';
    end if;

    update public.transactions
    set
      customer_id = requested_customer_id,
      metadata = coalesce(metadata, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
        'customerId', verified_customer.id,
        'customerName', verified_customer.name,
        'customerPhone', verified_customer.phone
      ))
    where id = saved_transaction_id
      and store_id = target_store_id;
  end if;

  return saved_transaction_id;
end;
$$;

create function public.process_pos_return(
  target_store_id uuid,
  original_transaction_id uuid,
  return_lines jsonb,
  refund_method text,
  return_reason text,
  terminal_token text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  return_result jsonb;
  raw_return_transaction_id text;
  return_transaction_id uuid;
  original_customer_id uuid;
  original_customer_name text;
  original_customer_phone text;
begin
  return_result := public.process_pos_return_customer_attribution_base(
    target_store_id,
    original_transaction_id,
    return_lines,
    refund_method,
    return_reason,
    terminal_token
  );

  raw_return_transaction_id := nullif(return_result ->> 'id', '');
  if raw_return_transaction_id is null
    or raw_return_transaction_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Return did not create a refund transaction';
  end if;
  return_transaction_id := raw_return_transaction_id::uuid;

  select
    transaction_row.customer_id,
    coalesce(transaction_row.metadata ->> 'customerName', customer_row.name),
    coalesce(transaction_row.metadata ->> 'customerPhone', customer_row.phone)
  into original_customer_id, original_customer_name, original_customer_phone
  from public.transactions transaction_row
  left join public.customers customer_row on customer_row.id = transaction_row.customer_id
  where transaction_row.id = original_transaction_id
    and transaction_row.store_id = target_store_id;

  if original_customer_id is not null then
    update public.transactions
    set
      customer_id = original_customer_id,
      metadata = coalesce(metadata, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
        'customerId', original_customer_id,
        'customerName', original_customer_name,
        'customerPhone', original_customer_phone
      ))
    where id = return_transaction_id
      and store_id = target_store_id;
  end if;

  return return_result;
end;
$$;

revoke all on function app.assert_transaction_customer_scope() from public, anon, authenticated;
revoke all on function public.list_store_customers(uuid, text, boolean) from public, anon, authenticated;
revoke all on function public.save_store_customer(uuid, uuid, text, text, text, text, text, boolean) from public, anon, authenticated;
revoke all on function public.retire_store_customer(uuid, uuid) from public, anon, authenticated;
revoke all on function public.list_store_customer_purchases(uuid, uuid, integer) from public, anon, authenticated;
revoke all on function public.list_terminal_customers(uuid, text, text) from public, anon, authenticated;
revoke all on function public.record_offline_transaction_customer_attribution_base(jsonb, text) from public, anon, authenticated;
revoke all on function public.process_pos_return_customer_attribution_base(uuid, uuid, jsonb, text, text, text) from public, anon, authenticated;
revoke all on function public.record_offline_transaction(jsonb, text) from public, anon, authenticated;
revoke all on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) from public, anon, authenticated;

grant execute on function public.list_store_customers(uuid, text, boolean) to authenticated;
grant execute on function public.save_store_customer(uuid, uuid, text, text, text, text, text, boolean) to authenticated;
grant execute on function public.retire_store_customer(uuid, uuid) to authenticated;
grant execute on function public.list_store_customer_purchases(uuid, uuid, integer) to authenticated;
grant execute on function public.list_terminal_customers(uuid, text, text) to anon, authenticated;
grant execute on function public.record_offline_transaction(jsonb, text) to anon, authenticated;
grant execute on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) to anon, authenticated;
