-- Rollback for 20261223010000_batch_b_high_money_fixes.sql.
--
-- WARNING: emergency only. This restores the pre-Batch-B behaviour:
-- offline sales dead-letter again on price/tax/retire changes, held
-- orders reject wholesale/pack/variant/customer prices, two terminals
-- can double-check-out a held order (loser dead-letters), FEFO eats
-- expired lots first, variant stock writers drift again, and Reports
-- falls back to capped client totals. Prefer fixing forward.
-- No data is deleted: open_orders Batch B columns stay (harmless),
-- flagged variance/duplicate metadata stays, stock already reconciled
-- stays reconciled. The frontend tolerates the missing RPCs.
-- Note: save_open_order restored here does not know customer_id /
-- price_tier columns; existing held orders keep their values.

drop function if exists public.claim_open_order(uuid, uuid, text);
drop function if exists public.get_report_totals(uuid, date, date, uuid);
drop function if exists public.reconcile_stock_derivation(uuid);
drop function if exists public.get_stock_reconciliation(uuid);
alter table public.branch_variant_inventory
  drop constraint if exists branch_variant_inventory_quantity_nonnegative;

drop function if exists public.list_open_orders(uuid, uuid, text, boolean);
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
revoke all on function public.list_open_orders(uuid, uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.list_open_orders(uuid, uuid, text, boolean) to anon, authenticated;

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
#variable_conflict use_column
-- Hotfix 20261219000001: the OUT parameters (id, order_number, version,
-- status) share names with open_orders columns, so the unqualified column
-- references in the INSERT/UPDATE ... RETURNING clauses below (and
-- version = version + 1 / where id = ... in the UPDATE) raised
-- ERROR 42702 column reference "id" is ambiguous at runtime and held
-- orders could not be saved. This bug predates whole-kyat rounding: it
-- was present verbatim in the original definition in
-- 20261212000000_add_branch_scoped_open_orders.sql and was carried over
-- unchanged by 20261219000000. The OUT parameters are never read as
-- variables in this body (saved_id/saved_number/saved_version/saved_status
-- are used instead), so resolving name conflicts in favour of columns
-- changes nothing else. Body is otherwise identical to 20261219000000.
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
  payload_rounding_adjustment numeric;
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
  payload_rounding_adjustment := nullif(order_payload ->> 'roundingAdjustment', '')::numeric;
  -- Same two total identities as checkout: exact legacy total, or the
  -- whole-kyat rounded total a current terminal holds the order at. The
  -- held total must match the eventual checkout total, so both sides of
  -- that comparison use the rounded value.
  if payload_subtotal is null or payload_total is null or payload_discount < 0 or payload_tax < 0
    or payload_discount > calculated_subtotal
    or abs(payload_subtotal - calculated_subtotal) > 0.01
    or not (
      abs(payload_total - (payload_subtotal - payload_discount + payload_tax)) <= 0.01
      or (
        payload_total = round(payload_total, 0)
        and abs(payload_total - round(payload_subtotal - payload_discount + payload_tax, 0)) <= 0.01
      )
    )
    or (
      payload_rounding_adjustment is not null
      and (
        abs(payload_rounding_adjustment) > 0.501
        or abs(
          (payload_subtotal - payload_discount + payload_tax + payload_rounding_adjustment)
          - payload_total
        ) > 0.01
      )
    ) then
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
revoke all on function public.save_open_order(uuid, uuid, integer, jsonb, text) from public, anon, authenticated;
grant execute on function public.save_open_order(uuid, uuid, integer, jsonb, text) to anon, authenticated;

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
revoke all on function public.cancel_open_order(uuid, uuid, integer, text, text, text) from public, anon, authenticated;
grant execute on function public.cancel_open_order(uuid, uuid, integer, text, text, text) to anon, authenticated;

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
revoke all on function public.record_offline_transaction(jsonb, text) from public, anon, authenticated;
grant execute on function public.record_offline_transaction(jsonb, text) to anon, authenticated;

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
revoke all on function public.save_product_variant(uuid, uuid, uuid, uuid, text, text, text, numeric, numeric, numeric, boolean) from public, anon;
grant execute on function public.save_product_variant(uuid, uuid, uuid, uuid, text, text, text, numeric, numeric, numeric, boolean) to authenticated;

create or replace function public.record_inventory_movement_branch_unscoped(movement_payload jsonb)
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
revoke all on function public.record_inventory_movement_branch_unscoped(jsonb) from public, anon, authenticated;

drop function if exists public.transfer_branch_inventory(uuid, uuid, uuid, uuid, numeric, text, uuid);
create or replace function public.transfer_branch_inventory(
  target_store_id uuid,
  source_branch_id uuid,
  destination_branch_id uuid,
  target_product_id uuid,
  transfer_quantity numeric,
  transfer_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  source_quantity numeric(14, 3);
  source_after numeric(14, 3);
  destination_after numeric(14, 3);
  normalized_reason text := nullif(btrim(coalesce(transfer_reason, '')), '');
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Branch inventory access denied';
  end if;

  if not app.store_has_module(target_store_id, 'multi_branch') then
    raise exception 'Enable the Multi-branch module before transferring stock';
  end if;

  if source_branch_id is null or destination_branch_id is null or target_product_id is null then
    raise exception 'Choose a product and two branches';
  end if;

  if source_branch_id = destination_branch_id then
    raise exception 'Choose two different branches';
  end if;

  if transfer_quantity is null or transfer_quantity <= 0 then
    raise exception 'Transfer quantity must be greater than zero';
  end if;

  perform app.resolve_store_branch(target_store_id, source_branch_id);
  perform app.resolve_store_branch(target_store_id, destination_branch_id);

  if not exists (
    select 1
    from public.products product_row
    where product_row.id = target_product_id
      and product_row.store_id = target_store_id
  ) then
    raise exception 'Product was not found for this shop';
  end if;

  perform pg_advisory_xact_lock(hashtext(target_store_id::text || ':' || target_product_id::text));

  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
  values (source_branch_id, target_store_id, target_product_id, 0)
  on conflict (branch_id, product_id) do nothing;

  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
  values (destination_branch_id, target_store_id, target_product_id, 0)
  on conflict (branch_id, product_id) do nothing;

  select inventory.quantity
  into source_quantity
  from public.branch_inventory inventory
  where inventory.branch_id = source_branch_id
    and inventory.product_id = target_product_id
  for update;

  if coalesce(source_quantity, 0) < transfer_quantity then
    raise exception 'Source branch does not have enough stock';
  end if;

  perform set_config('app.nexamint_branch_id', source_branch_id::text, true);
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
    'transfer',
    -transfer_quantity,
    0,
    coalesce(normalized_reason, 'Branch transfer out')
  )
  returning quantity_after into source_after;

  perform set_config('app.nexamint_branch_id', destination_branch_id::text, true);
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
    'transfer',
    transfer_quantity,
    0,
    coalesce(normalized_reason, 'Branch transfer in')
  )
  returning quantity_after into destination_after;

  return jsonb_build_object(
    'sourceBranchId', source_branch_id,
    'destinationBranchId', destination_branch_id,
    'productId', target_product_id,
    'quantity', transfer_quantity,
    'sourceQuantityAfter', source_after,
    'destinationQuantityAfter', destination_after
  );
end;
$$;
revoke all on function public.transfer_branch_inventory(uuid, uuid, uuid, uuid, numeric, text) from public, anon;
grant execute on function public.transfer_branch_inventory(uuid, uuid, uuid, uuid, numeric, text) to authenticated;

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
revoke all on function app.restock_pack_return() from public, anon, authenticated;
