-- Rollback for 20261219000000_add_whole_kyat_rounding.sql
--
-- Restores the four functions to their pre-migration definitions (copied from
-- 20260921000000, 20260930000000, 20261212000000 and 20261001000000 under
-- their wrapper-chain names). Run in the Supabase SQL editor only if the
-- migration itself must be undone.
--
-- WARNING: after this rollback, sales from a whole-kyat frontend with a
-- fractional subtotal will fail to sync again. Roll the frontend back first,
-- or keep this for a database-only emergency. The rounding_adjustment column
-- is intentionally left in place: old code ignores it, and dropping it would
-- destroy the audit trail for sales already recorded with an adjustment.
-- The optional drop at the end is commented out for that reason.
-- save_open_order additionally carries the 20261219000001
-- #variable_conflict hotfix (see inline comment); everything else is the
-- pre-migration definition. Hotfix 2 (20261219000002, ambiguity fixes in
-- process_pos_return_customer_attribution_base, list_open_order_events and
-- revoke_cashier_terminal_device) is intentionally NOT reverted here:
-- those bugs predate rounding and reverting would re-break returns,
-- open-order history and device revocation.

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
  target_shift_id uuid;
  stated_discount numeric(14, 2);
  configured_tax_rate numeric(6, 4);
  recorded_subtotal numeric(14, 2);
  recorded_discount numeric(14, 2);
  recorded_tax numeric(14, 2);
  recorded_total numeric(14, 2);
  trusted_tax numeric(14, 2);
  trusted_total numeric(14, 2);
  inserted_transaction_id uuid;
begin
  target_store_id := nullif(transaction_payload ->> 'storeId', '')::uuid;
  payload_local_id := nullif(btrim(coalesce(transaction_payload ->> 'localId', '')), '');

  if target_store_id is null then
    raise exception 'Transaction payload is missing storeId';
  end if;

  if terminal_token is null or btrim(terminal_token) = '' then
    raise exception 'Sales must be completed from a registered cashier terminal with an open cash shift';
  end if;

  select identity_row.device_id, identity_row.member_id, identity_row.member_name, identity_row.member_role
  into verified_device_id, verified_member_id, verified_member_name, verified_member_role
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

  stated_discount := coalesce(nullif(transaction_payload #>> '{totals,discount}', '')::numeric, 0);
  if stated_discount < 0 then
    raise exception 'Transaction discount cannot be negative';
  end if;
  if verified_member_role <> 'manager' and stated_discount > 0 then
    raise exception 'Only a manager can approve a cashier discount';
  end if;

  if coalesce(transaction_payload ->> 'cashShiftId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'An open cash shift is required before a cashier can complete a sale';
  end if;
  target_shift_id := (transaction_payload ->> 'cashShiftId')::uuid;

  if not exists (
    select 1
    from public.cash_shifts shift
    where shift.id = target_shift_id
      and shift.store_id = target_store_id
      and shift.device_id = verified_device_id
      and shift.member_id = verified_member_id
      and shift.status = 'open'
  ) then
    raise exception 'Cash shift is not open for this cashier and terminal';
  end if;

  select store.tax_rate
  into configured_tax_rate
  from public.stores store
  where store.id = target_store_id;

  if configured_tax_rate is null then
    raise exception 'Store checkout settings were not found';
  end if;

  inserted_transaction_id := public.record_offline_transaction_base(transaction_payload, terminal_token);

  select transaction_row.subtotal, transaction_row.discount, transaction_row.tax, transaction_row.total
  into recorded_subtotal, recorded_discount, recorded_tax, recorded_total
  from public.transactions transaction_row
  where transaction_row.id = inserted_transaction_id
    and transaction_row.store_id = target_store_id;

  trusted_tax := round(greatest(0, recorded_subtotal - recorded_discount) * configured_tax_rate, 0);
  trusted_total := recorded_subtotal - recorded_discount + trusted_tax;

  if abs(recorded_tax - trusted_tax) > 0.01 or abs(recorded_total - trusted_total) > 0.01 then
    raise exception 'Transaction tax does not match this store checkout setting';
  end if;

  update public.transactions transaction_row
  set
    cash_shift_id = target_shift_id,
    member_id = verified_member_id,
    metadata = coalesce(transaction_row.metadata, '{}'::jsonb) || jsonb_build_object(
      'cashierName', verified_member_name,
      'cashierMemberId', verified_member_id,
      'cashShiftId', target_shift_id,
      'taxRate', configured_tax_rate
    )
  where transaction_row.id = inserted_transaction_id;

  perform app.allocate_transaction_discount(inserted_transaction_id);
  return inserted_transaction_id;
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
-- Hotfix 20261219000001 also applies to this restored definition: without
-- it, the OUT parameters (id, order_number, version, status) make the
-- INSERT/UPDATE ... RETURNING clauses fail with ERROR 42702 (pre-existing
-- bug from 20261212000000, unrelated to rounding). Rolling back rounding
-- must not re-break held orders.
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

create or replace function public.process_pos_return_branch_unscoped(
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
  base_result jsonb;
  created_return_transaction_id uuid;
  source_sale public.transactions%rowtype;
  return_sale public.transactions%rowtype;
  source_merchandise numeric(14, 2);
  previously_returned_merchandise numeric(14, 2);
  previously_returned_tax numeric(14, 2);
  cumulative_returned_merchandise numeric(14, 2);
  cumulative_returned_tax numeric(14, 2);
  corrected_return_tax numeric(14, 2);
  corrected_return_total numeric(14, 2);
begin
  base_result := public.process_pos_return_base(
    target_store_id,
    original_transaction_id,
    return_lines,
    refund_method,
    return_reason,
    terminal_token
  );
  created_return_transaction_id := nullif(base_result ->> 'id', '')::uuid;

  if created_return_transaction_id is null then
    raise exception 'Return did not create a refund transaction';
  end if;

  -- The base function locks the source receipt. Lock it again here so this
  -- cumulative allocation remains serialized even when managers process
  -- returns from different terminals.
  select transaction_row.*
  into source_sale
  from public.transactions transaction_row
  where transaction_row.id = original_transaction_id
    and transaction_row.store_id = target_store_id
    and transaction_row.status = 'completed'
  for update;

  select transaction_row.*
  into return_sale
  from public.transactions transaction_row
  where transaction_row.id = created_return_transaction_id
    and transaction_row.store_id = target_store_id
    and transaction_row.status = 'completed'
  for update;

  if source_sale.id is null or return_sale.id is null then
    raise exception 'Return source or refund transaction was not found';
  end if;

  select coalesce(sum(item.line_total), 0)
  into source_merchandise
  from public.transaction_items item
  where item.transaction_id = source_sale.id;

  select
    coalesce(sum(-prior_return.subtotal), 0),
    coalesce(sum(-prior_return.tax), 0)
  into previously_returned_merchandise, previously_returned_tax
  from public.transaction_returns return_row
  join public.transactions prior_return on prior_return.id = return_row.return_transaction_id
  where return_row.store_id = target_store_id
    and return_row.original_transaction_id = source_sale.id
    and prior_return.status = 'completed'
    and prior_return.id <> created_return_transaction_id;

  cumulative_returned_merchandise := least(
    source_merchandise,
    previously_returned_merchandise + abs(return_sale.subtotal)
  );
  cumulative_returned_tax := case
    when source_merchandise <= 0 or coalesce(source_sale.tax, 0) <= 0 then 0
    -- Checkout tax is deliberately rounded to whole MMK. Allocate from the
    -- cumulative merchandise amount with the same precision so several
    -- partial returns always reconcile to the tax on the source receipt.
    when cumulative_returned_merchandise >= source_merchandise - 0.005 then source_sale.tax
    else round(source_sale.tax * cumulative_returned_merchandise / source_merchandise, 0)
  end;
  corrected_return_tax := greatest(
    0,
    least(
      coalesce(source_sale.tax, 0) - previously_returned_tax,
      cumulative_returned_tax - previously_returned_tax
    )
  );
  corrected_return_total := abs(return_sale.subtotal) + corrected_return_tax;

  update public.transactions transaction_row
  set
    tax = -corrected_return_tax,
    total = -corrected_return_total,
    metadata = coalesce(transaction_row.metadata, '{}'::jsonb) || jsonb_build_object(
      'refundAmount', corrected_return_total,
      'merchandiseRefund', abs(return_sale.subtotal),
      'refundTax', corrected_return_tax
    )
  where transaction_row.id = created_return_transaction_id;

  update public.payments payment
  set amount = -corrected_return_total
  where payment.store_id = target_store_id
    and payment.transaction_id = created_return_transaction_id
    and payment.status = 'completed';

  return base_result || jsonb_build_object(
    'refundAmount', corrected_return_total,
    'merchandiseRefund', abs(return_sale.subtotal),
    'refundTax', corrected_return_tax
  );
end;
$$;

revoke all on function public.record_offline_transaction_base(jsonb, text) from public, anon, authenticated;
revoke all on function public.record_offline_transaction_branch_unscoped(jsonb, text) from public, anon, authenticated;
revoke all on function public.process_pos_return_branch_unscoped(uuid, uuid, jsonb, text, text, text) from public, anon, authenticated;
revoke all on function public.save_open_order(uuid, uuid, integer, jsonb, text) from public, anon, authenticated;
grant execute on function public.save_open_order(uuid, uuid, integer, jsonb, text) to anon, authenticated;

-- Optional, destructive, and not required for rollback:
-- alter table public.transactions drop constraint if exists transactions_rounding_adjustment_range;
-- alter table public.transactions drop column if exists rounding_adjustment;
