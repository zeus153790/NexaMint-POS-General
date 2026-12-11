-- Branch-scoped held orders. Draft orders do not reserve stock; checkout remains
-- the sole authority for stock, current price, tax, and cash-shift validation.

create table if not exists public.open_orders (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid not null references public.branches(id) on delete restrict,
  local_id text not null check (length(btrim(local_id)) between 1 and 100),
  order_number text not null,
  customer_name text,
  table_reference text,
  customer_reference text,
  assigned_to_member_id uuid references public.store_members(id) on delete set null,
  status text not null default 'held' check (status in ('open', 'held', 'preparing', 'ready', 'completed', 'cancelled')),
  version integer not null default 1 check (version > 0),
  items jsonb not null check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) between 1 and 100),
  subtotal numeric(14, 2) not null check (subtotal >= 0),
  discount numeric(14, 2) not null default 0 check (discount >= 0),
  tax numeric(14, 2) not null default 0 check (tax >= 0),
  total numeric(14, 2) not null check (total >= 0),
  notes text,
  transaction_id uuid references public.transactions(id) on delete set null,
  checkout_local_id text,
  created_by uuid references auth.users(id) on delete set null,
  cancelled_at timestamptz,
  cancelled_by_user_id uuid references auth.users(id) on delete set null,
  cancelled_by_member_id uuid references public.store_members(id) on delete set null,
  cancellation_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint open_orders_cancellation_audit_check check (
    (status = 'cancelled' and cancelled_at is not null
      and length(btrim(coalesce(cancellation_reason, ''))) between 1 and 500
      and (cancelled_by_user_id is not null or cancelled_by_member_id is not null))
    or (status <> 'cancelled' and cancelled_at is null and cancelled_by_user_id is null
      and cancelled_by_member_id is null and cancellation_reason is null)
  ),
  unique (store_id, id),
  unique (store_id, local_id),
  unique (store_id, order_number)
);

create index if not exists idx_open_orders_store_branch_status
  on public.open_orders (store_id, branch_id, status, updated_at desc);
create unique index if not exists idx_open_orders_checkout_local_id
  on public.open_orders (store_id, checkout_local_id) where checkout_local_id is not null;
alter table public.open_orders enable row level security;
revoke all on table public.open_orders from public, anon, authenticated;

create table if not exists public.open_order_events (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  order_id uuid not null,
  branch_id uuid not null references public.branches(id) on delete restrict,
  actor_user_id uuid references auth.users(id) on delete set null,
  actor_member_id uuid references public.store_members(id) on delete set null,
  event_type text not null check (event_type in ('created', 'updated', 'cancelled', 'completed')),
  version integer not null check (version > 0),
  event_data jsonb not null default '{}'::jsonb check (pg_column_size(event_data) <= 262144),
  created_at timestamptz not null default now(),
  foreign key (store_id, order_id) references public.open_orders(store_id, id) on delete cascade
);
create index if not exists idx_open_order_events_order_created
  on public.open_order_events (store_id, order_id, created_at desc);
alter table public.open_order_events enable row level security;
revoke all on table public.open_order_events from public, anon, authenticated;

drop function if exists public.list_open_orders(uuid, uuid, text);
create or replace function public.list_open_orders(
  target_store_id uuid,
  target_branch_id uuid default null,
  terminal_token text default null,
  include_history boolean default false
)
returns table (
  id uuid, local_id text, store_id uuid, branch_id uuid, branch_name text, order_number text,
  customer_name text, table_reference text, customer_reference text,
  assigned_to_member_id uuid, status text, version integer, items jsonb,
  subtotal numeric, discount numeric, tax numeric, total numeric, notes text,
  transaction_id uuid, created_at timestamptz, updated_at timestamptz,
  cancelled_at timestamptz, cancelled_by_name text, cancellation_reason text
)
language plpgsql
security definer
set search_path = public
as $$
declare terminal_identity record; resolved_branch_id uuid; owner_access boolean := false;
begin
  if target_store_id is null or not app.store_has_module(target_store_id, 'open_orders') then
    raise exception 'Open orders are not enabled for this shop';
  end if;
  if auth.uid() is not null and app.can_manage_store_staff(target_store_id) then
    owner_access := true;
    if target_branch_id is not null and not exists (
      select 1 from public.branches branch where branch.id = target_branch_id and branch.store_id = target_store_id
    ) then raise exception 'Order branch does not belong to this shop'; end if;
    resolved_branch_id := target_branch_id;
  else
    select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null then raise exception 'A registered shop terminal is required'; end if;
    resolved_branch_id := terminal_identity.branch_id;
    if target_branch_id is not null and target_branch_id <> resolved_branch_id then
      raise exception 'This terminal cannot access another branch';
    end if;
  end if;
  return query
  select order_row.id, order_row.local_id, order_row.store_id, order_row.branch_id, branch.name, order_row.order_number,
    order_row.customer_name, order_row.table_reference, order_row.customer_reference,
    order_row.assigned_to_member_id, order_row.status, order_row.version,
    case when owner_access then order_row.items else (
      select coalesce(jsonb_agg(line.value - 'unitCost' order by line.ordinality), '[]'::jsonb)
      from jsonb_array_elements(order_row.items) with ordinality as line(value, ordinality)
    ) end,
    order_row.subtotal, order_row.discount, order_row.tax, order_row.total, order_row.notes,
    order_row.transaction_id, order_row.created_at, order_row.updated_at,
    order_row.cancelled_at,
    coalesce(cancelled_member.name, case when order_row.cancelled_by_user_id is not null then 'Shop owner' end),
    order_row.cancellation_reason
  from public.open_orders order_row
  join public.branches branch on branch.id = order_row.branch_id
  left join public.store_members cancelled_member
    on cancelled_member.id = order_row.cancelled_by_member_id and cancelled_member.store_id = order_row.store_id
  where order_row.store_id = target_store_id
    and ((owner_access and (resolved_branch_id is null or order_row.branch_id = resolved_branch_id))
      or (not owner_access and order_row.branch_id = resolved_branch_id))
    and ((include_history and order_row.status in ('completed', 'cancelled'))
      or (not include_history and order_row.status in ('open', 'held', 'preparing', 'ready')))
  order by order_row.updated_at desc
  limit case when include_history then 100 else 500 end;
end;
$$;

create or replace function public.cancel_open_order(
  target_store_id uuid,
  target_order_id uuid,
  expected_version integer,
  reason_value text,
  terminal_token text default null,
  target_local_id text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare order_row public.open_orders%rowtype; terminal_identity record; owner_access boolean := false; resolved_branch_id uuid; member_id_value uuid; cancelled_version integer;
begin
  if target_store_id is null or not app.store_has_module(target_store_id, 'open_orders') then raise exception 'Open orders are not enabled'; end if;
  if auth.uid() is not null and app.can_manage_store_staff(target_store_id) then
    owner_access := true;
  else
    select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null or terminal_identity.member_role <> 'manager' then raise exception 'A manager terminal is required to cancel an order'; end if;
    resolved_branch_id := terminal_identity.branch_id;
    member_id_value := terminal_identity.member_id;
  end if;
  if length(btrim(coalesce(reason_value, ''))) not between 1 and 500 then raise exception 'A cancellation reason is required'; end if;
  if target_order_id is null and nullif(btrim(target_local_id), '') is null then raise exception 'Order identity is required'; end if;
  select * into order_row from public.open_orders
  where store_id = target_store_id
    and ((target_order_id is not null and id = target_order_id)
      or (target_order_id is null and local_id = target_local_id))
  for update;
  if order_row.id is null then raise exception 'Active open order was not found'; end if;
  if not owner_access and order_row.branch_id <> resolved_branch_id then raise exception 'Order belongs to another branch'; end if;
  if order_row.status = 'cancelled' then return; end if;
  if order_row.status = 'completed' then raise exception 'Completed orders cannot be cancelled'; end if;
  if target_order_id is not null and (expected_version is null or expected_version <> order_row.version) then
    raise exception 'Order changed on another terminal. Refresh before cancelling';
  end if;
  update public.open_orders set status = 'cancelled', version = version + 1, updated_at = now(),
    cancelled_at = now(), cancelled_by_user_id = case when owner_access then auth.uid() else null end,
    cancelled_by_member_id = member_id_value, cancellation_reason = btrim(reason_value)
  where id = order_row.id and store_id = target_store_id
  returning version into cancelled_version;
  insert into public.open_order_events(store_id, order_id, branch_id, actor_user_id, actor_member_id, event_type, version, event_data)
  values (
    target_store_id, order_row.id, order_row.branch_id,
    case when owner_access then auth.uid() else null end, member_id_value,
    'cancelled', cancelled_version, jsonb_build_object('reason', btrim(reason_value), 'orderNumber', order_row.order_number)
  );
end;
$$;

do $$
begin
  if to_regprocedure('public.record_offline_transaction_open_order_base(jsonb,text)') is null
    and to_regprocedure('public.record_offline_transaction(jsonb,text)') is not null then
    alter function public.record_offline_transaction(jsonb, text) rename to record_offline_transaction_open_order_base;
  end if;
end;
$$;

create or replace function public.record_offline_transaction(transaction_payload jsonb, terminal_token text default null)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  target_store_id uuid := nullif(transaction_payload ->> 'storeId', '')::uuid;
  order_id uuid;
  order_row public.open_orders%rowtype;
  terminal_identity record;
  checkout_member_id uuid;
  completed_version integer;
  canonical_order_items jsonb;
  canonical_sale_items jsonb;
  saved_transaction_id uuid;
  local_transaction_id text := nullif(transaction_payload ->> 'localId', '');
begin
  if target_store_id is null then raise exception 'Transaction payload is missing storeId'; end if;
  if nullif(transaction_payload ->> 'openOrderId', '') is null then
    return public.record_offline_transaction_open_order_base(transaction_payload - 'openOrderId', terminal_token);
  end if;
  if transaction_payload ->> 'openOrderId' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Open order id is invalid';
  end if;
  if not app.store_has_module(target_store_id, 'open_orders') then raise exception 'Open orders are not enabled for this shop'; end if;
  order_id := (transaction_payload ->> 'openOrderId')::uuid;
  select * into order_row from public.open_orders
  where id = order_id and store_id = target_store_id for update;
  if order_row.id is null then raise exception 'Open order was not found for this shop'; end if;

  if auth.uid() is not null and app.can_manage_store_staff(target_store_id) then
    if nullif(transaction_payload ->> 'branchId', '')::uuid is distinct from order_row.branch_id then
      raise exception 'Sale and held order must use the same branch';
    end if;
  else
    select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null or terminal_identity.branch_id <> order_row.branch_id then
      raise exception 'This terminal cannot check out an order from another branch';
    end if;
    checkout_member_id := terminal_identity.member_id;
  end if;

  if order_row.status in ('completed', 'cancelled') then
    if order_row.status <> 'completed' or order_row.checkout_local_id is distinct from local_transaction_id then
      raise exception 'This open order is no longer available for checkout';
    end if;
  else
    select coalesce(jsonb_agg(jsonb_build_object(
      'lineId', item.value ->> 'lineId', 'productId', item.value ->> 'productId',
      'variantId', nullif(item.value ->> 'variantId', ''), 'quantity', (item.value ->> 'quantity')::numeric,
      'unitPrice', (item.value ->> 'unitPrice')::numeric
    ) order by item.value ->> 'lineId'), '[]'::jsonb)
    into canonical_order_items from jsonb_array_elements(order_row.items) item(value);
    select coalesce(jsonb_agg(jsonb_build_object(
      'lineId', item.value ->> 'lineId', 'productId', item.value ->> 'productId',
      'variantId', nullif(item.value ->> 'variantId', ''), 'quantity', (item.value ->> 'quantity')::numeric,
      'unitPrice', (item.value ->> 'unitPrice')::numeric
    ) order by item.value ->> 'lineId'), '[]'::jsonb)
    into canonical_sale_items from jsonb_array_elements(coalesce(transaction_payload -> 'items', '[]'::jsonb)) item(value);
    if canonical_order_items <> canonical_sale_items
      or round(order_row.discount, 2) <> round(coalesce((transaction_payload #>> '{totals,discount}')::numeric, 0), 2)
      or round(order_row.total, 2) <> round(coalesce((transaction_payload #>> '{totals,total}')::numeric, 0), 2) then
      raise exception 'The checkout cart changed from the held order. Save or reload it before payment';
    end if;
  end if;

  saved_transaction_id := public.record_offline_transaction_open_order_base(transaction_payload - 'openOrderId', terminal_token);
  if saved_transaction_id is null then raise exception 'Checkout did not create a transaction'; end if;
  update public.open_orders set status = 'completed', transaction_id = saved_transaction_id,
    checkout_local_id = local_transaction_id, version = version + 1, updated_at = now()
  where id = order_id and store_id = target_store_id and status <> 'completed'
  returning version into completed_version;
  if completed_version is not null then
    insert into public.open_order_events(store_id, order_id, branch_id, actor_user_id, actor_member_id, event_type, version, event_data)
    values (
      target_store_id, order_id, order_row.branch_id,
      case when auth.uid() is not null and app.can_manage_store_staff(target_store_id) then auth.uid() else null end,
      checkout_member_id, 'completed', completed_version,
      jsonb_build_object('transactionId', saved_transaction_id, 'transactionLocalId', local_transaction_id)
    );
  end if;
  return saved_transaction_id;
end;
$$;

create or replace function public.save_open_order(
  target_store_id uuid,
  target_order_id uuid,
  expected_version integer,
  order_payload jsonb,
  terminal_token text default null
)
returns table (id uuid, order_number text, version integer, status text)
language plpgsql
security definer
set search_path = public
as $$
declare
  terminal_identity record;
  owner_access boolean := false;
  resolved_branch_id uuid;
  member_id_value uuid;
  member_role_value text;
  requested_member_id uuid;
  order_row public.open_orders%rowtype;
  local_id_value text;
  item_value jsonb;
  normalized_items jsonb := '[]'::jsonb;
  audit_items jsonb := '[]'::jsonb;
  previous_audit_items jsonb := '[]'::jsonb;
  normalized_item jsonb;
  product_row public.products%rowtype;
  variant_row public.product_variants%rowtype;
  item_product_id uuid;
  item_variant_id uuid;
  item_qty numeric;
  expected_price numeric;
  calculated_subtotal numeric := 0;
  payload_subtotal numeric;
  payload_discount numeric;
  payload_tax numeric;
  payload_total numeric;
  requested_status text;
  saved_id uuid;
  saved_number text;
  saved_version integer;
  saved_status text;
begin
  if target_store_id is null or not app.store_has_module(target_store_id, 'open_orders') then
    raise exception 'Open orders are not enabled for this shop';
  end if;
  if order_payload is null or pg_column_size(order_payload) > 65536
    or jsonb_typeof(order_payload -> 'items') <> 'array'
    or jsonb_array_length(order_payload -> 'items') not between 1 and 100 then
    raise exception 'Order details are invalid or too large';
  end if;
  local_id_value := nullif(btrim(order_payload ->> 'localId'), '');
  if local_id_value is null or length(local_id_value) > 100 then raise exception 'Order local id is invalid'; end if;

  if auth.uid() is not null and app.can_manage_store_staff(target_store_id) then
    owner_access := true;
    if coalesce(order_payload ->> 'branchId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Choose an active branch in this shop';
    end if;
    resolved_branch_id := (order_payload ->> 'branchId')::uuid;
    if not exists (
      select 1 from public.branches branch where branch.id = resolved_branch_id and branch.store_id = target_store_id and branch.is_active
    ) then raise exception 'Choose an active branch in this shop'; end if;
  else
    select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null then raise exception 'A registered shop terminal is required'; end if;
    resolved_branch_id := terminal_identity.branch_id;
    member_id_value := terminal_identity.member_id;
    member_role_value := terminal_identity.member_role;
  end if;

  if nullif(order_payload ->> 'assignedToMemberId', '') is not null
    and (order_payload ->> 'assignedToMemberId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Assigned staff member is invalid';
  end if;
  requested_member_id := nullif(order_payload ->> 'assignedToMemberId', '')::uuid;

  requested_status := coalesce(nullif(order_payload ->> 'status', ''), 'held');
  if requested_status not in ('open', 'held', 'preparing', 'ready') then raise exception 'Order status is invalid'; end if;

  for item_value in select value from jsonb_array_elements(order_payload -> 'items') as lines(value)
  loop
    item_qty := nullif(item_value ->> 'quantity', '')::numeric;
    if item_qty is null or item_qty <= 0 or item_qty > 100000 then raise exception 'Order item quantity is invalid'; end if;
    if coalesce(nullif(item_value ->> 'roundNumber', '')::integer, 1) not between 1 and 100 then
      raise exception 'Order round is invalid';
    end if;

    if item_value ->> 'productId' = 'manual' then
      if not app.store_has_module(target_store_id, 'manual_sales') then raise exception 'Manual sales are not enabled'; end if;
      expected_price := nullif(item_value ->> 'unitPrice', '')::numeric;
      if expected_price is null or expected_price < 0 then raise exception 'Manual order price is invalid'; end if;
      normalized_item := jsonb_build_object(
        'lineId', coalesce(item_value ->> 'lineId', extensions.gen_random_uuid()::text),
        'productId', 'manual', 'productName', left(coalesce(item_value ->> 'productName', 'Manual item'), 180),
        'sku', 'MANUAL', 'counterId', item_value ->> 'counterId', 'unitPrice', expected_price,
        'quantity', item_qty, 'roundNumber', coalesce(nullif(item_value ->> 'roundNumber', '')::integer, 1)
      );
    else
      if coalesce(item_value ->> 'productId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        raise exception 'Order product is invalid';
      end if;
      item_product_id := (item_value ->> 'productId')::uuid;
      select * into product_row from public.products product
      where product.id = item_product_id and product.store_id = target_store_id and product.is_active;
      if product_row.id is null then raise exception 'An order product is no longer active'; end if;

      item_variant_id := null;
      variant_row := null;
      if nullif(item_value ->> 'variantId', '') is not null then
        if (item_value ->> 'variantId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then raise exception 'Order variant is invalid'; end if;
        item_variant_id := (item_value ->> 'variantId')::uuid;
        select * into variant_row from public.product_variants variant
        where variant.id = item_variant_id and variant.product_id = product_row.id and variant.store_id = target_store_id and variant.is_active;
        if variant_row.id is null then raise exception 'An order variant is no longer active'; end if;
        expected_price := product_row.price + variant_row.price_delta;
      else
        expected_price := product_row.price;
      end if;
      if nullif(item_value ->> 'unitPrice', '') is null
        or abs((item_value ->> 'unitPrice')::numeric - expected_price) > 0.005 then
        raise exception 'A product price changed. Refresh the order before saving it';
      end if;
      normalized_item := jsonb_build_object(
        'lineId', coalesce(item_value ->> 'lineId', extensions.gen_random_uuid()::text),
        'productId', product_row.id, 'variantId', item_variant_id,
        'productName', product_row.name, 'sku', coalesce(variant_row.sku, product_row.sku),
        'counterId', product_row.counter_id, 'unitPrice', expected_price, 'unitCost', product_row.cost,
        'quantity', item_qty, 'variantLabel', variant_row.label,
        'roundNumber', coalesce(nullif(item_value ->> 'roundNumber', '')::integer, 1),
        'batchNumber', item_value ->> 'batchNumber', 'serialNumber', item_value ->> 'serialNumber',
        'warrantyMonths', nullif(item_value ->> 'warrantyMonths', '')
      );
    end if;
    calculated_subtotal := calculated_subtotal + expected_price * item_qty;
    normalized_items := normalized_items || jsonb_build_array(normalized_item);
  end loop;

  payload_subtotal := nullif(order_payload ->> 'subtotal', '')::numeric;
  payload_discount := coalesce(nullif(order_payload ->> 'discount', '')::numeric, 0);
  payload_tax := coalesce(nullif(order_payload ->> 'tax', '')::numeric, 0);
  payload_total := nullif(order_payload ->> 'total', '')::numeric;
  if payload_subtotal is null or payload_total is null or payload_discount < 0 or payload_tax < 0
    or payload_discount > calculated_subtotal
    or abs(payload_subtotal - calculated_subtotal) > 0.01
    or abs(payload_total - (payload_subtotal - payload_discount + payload_tax)) > 0.01 then
    raise exception 'Order totals do not match its current products';
  end if;
  select coalesce(jsonb_agg(line.value - 'unitCost' order by line.ordinality), '[]'::jsonb)
  into audit_items
  from jsonb_array_elements(normalized_items) with ordinality as line(value, ordinality);

  if target_order_id is null then
    select * into order_row from public.open_orders order_record
    where order_record.store_id = target_store_id and order_record.local_id = local_id_value for update;
    if order_row.id is not null then
      target_order_id := order_row.id;
      expected_version := order_row.version;
    end if;
  end if;

  if target_order_id is null then
    saved_number := 'H-' || to_char(now() at time zone 'Asia/Yangon', 'YYMMDD') || '-' || upper(substr(extensions.gen_random_uuid()::text, 1, 5));
    requested_member_id := coalesce(requested_member_id, member_id_value);
    if requested_member_id is not null and not exists (
      select 1 from public.store_members member
      join public.store_member_branches member_branch
        on member_branch.member_id = member.id
        and member_branch.store_id = target_store_id
        and member_branch.branch_id = resolved_branch_id
      where member.id = requested_member_id and member.store_id = target_store_id
        and member.is_active and member.role in ('cashier', 'manager')
    ) then raise exception 'Assigned staff member is not active at this branch'; end if;
    if not owner_access and member_role_value = 'cashier'
      and requested_member_id is not null and requested_member_id <> member_id_value then
      raise exception 'Cashiers can only assign orders to themselves';
    end if;
    insert into public.open_orders(
      store_id, branch_id, local_id, order_number, customer_name, table_reference, customer_reference,
      assigned_to_member_id, status, items, subtotal, discount, tax, total, notes, created_by
    ) values (
      target_store_id, resolved_branch_id, local_id_value, saved_number,
      nullif(btrim(coalesce(order_payload ->> 'customerName', '')), ''),
      nullif(btrim(coalesce(order_payload ->> 'tableReference', '')), ''),
      nullif(btrim(coalesce(order_payload ->> 'customerReference', '')), ''),
      requested_member_id,
      requested_status, normalized_items, round(payload_subtotal, 2), round(payload_discount, 2),
      round(payload_tax, 2), round(payload_total, 2), nullif(btrim(coalesce(order_payload ->> 'notes', '')), ''),
      case when owner_access then auth.uid() else null end
    ) returning id, order_number, version, status into saved_id, saved_number, saved_version, saved_status;
    insert into public.open_order_events(store_id, order_id, branch_id, actor_user_id, actor_member_id, event_type, version, event_data)
    values (
      target_store_id, saved_id, resolved_branch_id, case when owner_access then auth.uid() else null end,
      member_id_value, 'created', saved_version,
      jsonb_build_object(
        'status', saved_status, 'total', round(payload_total, 2), 'items', audit_items,
        'customerName', nullif(btrim(coalesce(order_payload ->> 'customerName', '')), ''),
        'tableReference', nullif(btrim(coalesce(order_payload ->> 'tableReference', '')), ''),
        'customerReference', nullif(btrim(coalesce(order_payload ->> 'customerReference', '')), ''),
        'assignedToMemberId', requested_member_id,
        'notes', nullif(btrim(coalesce(order_payload ->> 'notes', '')), '')
      )
    );
  else
    select * into order_row from public.open_orders order_record
    where order_record.id = target_order_id and order_record.store_id = target_store_id for update;
    if order_row.id is null then raise exception 'Open order was not found'; end if;
    if order_row.local_id <> local_id_value then raise exception 'Order identity does not match this device draft'; end if;
    if order_row.branch_id <> resolved_branch_id then raise exception 'Order belongs to another branch'; end if;
    if order_row.status in ('completed', 'cancelled') then raise exception 'This order can no longer be changed'; end if;
    select coalesce(jsonb_agg(line.value - 'unitCost' order by line.ordinality), '[]'::jsonb)
    into previous_audit_items
    from jsonb_array_elements(order_row.items) with ordinality as line(value, ordinality);
    requested_member_id := coalesce(requested_member_id, order_row.assigned_to_member_id, member_id_value);
    if requested_member_id is not null and not exists (
      select 1 from public.store_members member
      join public.store_member_branches member_branch
        on member_branch.member_id = member.id
        and member_branch.store_id = target_store_id
        and member_branch.branch_id = resolved_branch_id
      where member.id = requested_member_id and member.store_id = target_store_id
        and member.is_active and member.role in ('cashier', 'manager')
    ) then raise exception 'Assigned staff member is not active at this branch'; end if;
    if not owner_access and member_role_value = 'cashier'
      and requested_member_id is not null
      and requested_member_id <> member_id_value
      and requested_member_id is distinct from order_row.assigned_to_member_id then
      raise exception 'Cashiers can only assign orders to themselves';
    end if;
    if expected_version is null or expected_version <> order_row.version then
      if order_row.status = requested_status
        and order_row.items = normalized_items
        and order_row.customer_name is not distinct from nullif(btrim(coalesce(order_payload ->> 'customerName', '')), '')
        and order_row.table_reference is not distinct from nullif(btrim(coalesce(order_payload ->> 'tableReference', '')), '')
        and order_row.customer_reference is not distinct from nullif(btrim(coalesce(order_payload ->> 'customerReference', '')), '')
        and order_row.assigned_to_member_id is not distinct from requested_member_id
        and order_row.subtotal = round(payload_subtotal, 2)
        and order_row.discount = round(payload_discount, 2)
        and order_row.tax = round(payload_tax, 2)
        and order_row.total = round(payload_total, 2)
        and order_row.notes is not distinct from nullif(btrim(coalesce(order_payload ->> 'notes', '')), '') then
        return query select order_row.id, order_row.order_number, order_row.version, order_row.status;
        return;
      end if;
      raise exception 'Order changed on another terminal. Refresh before saving';
    end if;
    update public.open_orders set
      customer_name = nullif(btrim(coalesce(order_payload ->> 'customerName', '')), ''),
      table_reference = nullif(btrim(coalesce(order_payload ->> 'tableReference', '')), ''),
      customer_reference = nullif(btrim(coalesce(order_payload ->> 'customerReference', '')), ''),
      assigned_to_member_id = coalesce(requested_member_id, order_row.assigned_to_member_id),
      status = requested_status, version = version + 1, items = normalized_items,
      subtotal = round(payload_subtotal, 2), discount = round(payload_discount, 2),
      tax = round(payload_tax, 2), total = round(payload_total, 2),
      notes = nullif(btrim(coalesce(order_payload ->> 'notes', '')), ''), updated_at = now()
    where id = target_order_id and store_id = target_store_id
    returning id, order_number, version, status into saved_id, saved_number, saved_version, saved_status;
    insert into public.open_order_events(store_id, order_id, branch_id, actor_user_id, actor_member_id, event_type, version, event_data)
    values (
      target_store_id, saved_id, resolved_branch_id, case when owner_access then auth.uid() else null end,
      member_id_value, 'updated', saved_version,
      jsonb_build_object(
        'before', jsonb_build_object(
          'status', order_row.status, 'total', order_row.total, 'items', previous_audit_items,
          'customerName', order_row.customer_name, 'tableReference', order_row.table_reference,
          'customerReference', order_row.customer_reference, 'assignedToMemberId', order_row.assigned_to_member_id,
          'notes', order_row.notes
        ),
        'after', jsonb_build_object(
          'status', saved_status, 'total', round(payload_total, 2), 'items', audit_items,
          'customerName', nullif(btrim(coalesce(order_payload ->> 'customerName', '')), ''),
          'tableReference', nullif(btrim(coalesce(order_payload ->> 'tableReference', '')), ''),
          'customerReference', nullif(btrim(coalesce(order_payload ->> 'customerReference', '')), ''),
          'assignedToMemberId', requested_member_id,
          'notes', nullif(btrim(coalesce(order_payload ->> 'notes', '')), '')
        )
      )
    );
  end if;

  return query select saved_id, saved_number, saved_version, saved_status;
end;
$$;

create or replace function public.list_open_order_events(
  target_store_id uuid,
  target_order_id uuid,
  terminal_token text default null
)
returns table (
  id uuid, event_type text, version integer, actor_name text, event_data jsonb, created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  order_row public.open_orders%rowtype;
  terminal_identity record;
  owner_access boolean := false;
  resolved_branch_id uuid;
begin
  if target_store_id is null or target_order_id is null
    or not app.store_has_module(target_store_id, 'open_orders') then
    raise exception 'Open order history is unavailable';
  end if;
  if auth.uid() is not null and app.can_manage_store_staff(target_store_id) then
    owner_access := true;
  else
    select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null or terminal_identity.member_role <> 'manager' then
      raise exception 'Manager access is required to view order history';
    end if;
    resolved_branch_id := terminal_identity.branch_id;
  end if;
  select * into order_row from public.open_orders
  where id = target_order_id and store_id = target_store_id;
  if order_row.id is null then raise exception 'Open order was not found'; end if;
  if not owner_access and order_row.branch_id <> resolved_branch_id then raise exception 'Order belongs to another branch'; end if;
  return query
  select event.id, event.event_type, event.version, coalesce(actor.name, 'Shop owner'), event.event_data, event.created_at
  from public.open_order_events event
  left join public.store_members actor
    on actor.id = event.actor_member_id and actor.store_id = event.store_id
  where event.store_id = target_store_id and event.order_id = target_order_id
    and (owner_access or event.branch_id = resolved_branch_id)
  order by event.created_at desc
  limit 100;
end;
$$;

revoke all on function public.list_open_orders(uuid, uuid, text, boolean) from public, anon, authenticated;
revoke all on function public.save_open_order(uuid, uuid, integer, jsonb, text) from public, anon, authenticated;
revoke all on function public.cancel_open_order(uuid, uuid, integer, text, text, text) from public, anon, authenticated;
revoke all on function public.list_open_order_events(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.record_offline_transaction_open_order_base(jsonb, text) from public, anon, authenticated;
revoke all on function public.record_offline_transaction(jsonb, text) from public, anon, authenticated;
grant execute on function public.list_open_orders(uuid, uuid, text, boolean) to anon, authenticated;
grant execute on function public.save_open_order(uuid, uuid, integer, jsonb, text) to anon, authenticated;
grant execute on function public.cancel_open_order(uuid, uuid, integer, text, text, text) to anon, authenticated;
grant execute on function public.list_open_order_events(uuid, uuid, text) to anon, authenticated;
grant execute on function public.record_offline_transaction(jsonb, text) to anon, authenticated;
