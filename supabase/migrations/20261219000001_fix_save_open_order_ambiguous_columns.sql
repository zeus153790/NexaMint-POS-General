-- Hotfix: save_open_order ambiguous column references (ERROR 42702).
--
-- public.save_open_order returns table (id, order_number, version, status),
-- and those OUT parameter names collide with public.open_orders columns.
-- The INSERT ... returning id, order_number, version, status, the UPDATE's
-- version = version + 1 and where id = ..., and its RETURNING clause all
-- raised 'column reference "id" is ambiguous' at runtime, so saving a held
-- order failed. PL/pgSQL only reports this when the statement executes,
-- which is why creating the function succeeded.
--
-- Root cause is pre-existing, not whole-kyat rounding: the ambiguous
-- statements were present verbatim in the original definition in
-- 20261212000000_add_branch_scoped_open_orders.sql; the rounding migration
-- 20261219000000 copied the body with only total-identity changes. The
-- rounding acceptance test (case 12, held order) was the first scripted
-- exercise of this path and exposed it.
--
-- Fix: redefine only save_open_order, body identical to 20261219000000
-- plus '#variable_conflict use_column'. The OUT parameters are never read
-- as variables in the body (saved_* variables carry the values), so
-- resolving conflicts toward columns is safe and covers every ambiguous
-- site at once. The other three functions redefined by 20261219000000
-- (record_offline_transaction_base,
-- record_offline_transaction_branch_unscoped,
-- process_pos_return_branch_unscoped) were audited statement by statement:
-- they return uuid/jsonb (no OUT parameters), every declared variable is
-- prefixed so it cannot collide with a column, and their column references
-- are already qualified or unambiguous. They are not touched here.
--
-- Safe to apply while old and new frontends are live: signature, totals
-- logic and privileges are unchanged; held orders simply start working.
-- Re-running this file is a no-op redefinition.

do $$
declare
  function_body text;
begin
  if to_regprocedure('public.save_open_order(uuid,uuid,integer,jsonb,text)') is null then
    raise exception 'save_open_order hotfix aborted: function is missing. Apply the earlier migrations first.';
  end if;

  select pg_get_functiondef('public.save_open_order(uuid,uuid,integer,jsonb,text)'::regprocedure)
    into function_body;
  -- Drift anchor: live body must be the whole-kyat version (or already this
  -- hotfix). Anything else was changed outside the repository; reconcile by
  -- hand instead of silently overwriting it. Note pg_get_functiondef does
  -- not echo the #variable_conflict directive, so idempotency is detected
  -- via the hotfix comment marker in the body.
  if function_body not like '%payload_rounding_adjustment%' then
    raise exception 'save_open_order hotfix aborted: live body is not the 20261219000000 whole-kyat definition (drift or rounding migration not applied).';
  end if;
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

-- Re-assert the existing privileges (create or replace preserves them):
-- save_open_order stays a terminal RPC.
revoke all on function public.save_open_order(uuid, uuid, integer, jsonb, text) from public, anon, authenticated;
grant execute on function public.save_open_order(uuid, uuid, integer, jsonb, text) to anon, authenticated;
