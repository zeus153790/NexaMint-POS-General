-- Rollback for 20261220100000_money_recovery_late_sync_and_return_idempotency.sql
--
-- Restores the three functions to their pre-S1 definitions (copied from
-- 20261219000000 under their wrapper-chain names, and the outer
-- process_pos_return from 20261009000000). Run in the Supabase SQL editor
-- only if the migration itself must be undone.
--
-- WARNING: after this rollback, queued sales on closed shifts are rejected
-- again and return retries can double-refund. Roll the frontend back first
-- (or accept that S1 frontends degrade to pre-S1 behavior: their
-- clientReturnId line key is ignored by the restored return core, and
-- dead-lettered sales stay resolvable in the UI).
-- The late_shift_sync / client_return_id columns and their indexes are
-- intentionally left in place: old code ignores them, and dropping them
-- would destroy the audit trail for late sales and keyed returns already
-- recorded. The optional drops at the end are commented out for that reason.

-- Core sale write, pre-S1 (20261219000000).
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

-- Checkout settings wrapper, pre-S1 (20261219000000).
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
  trusted_rounded_total numeric(14, 2);
  recorded_rounding_adjustment numeric(14, 2);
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
    metadata = coalesce(transaction_row.metadata, '{}'::jsonb) || jsonb_build_object(
      'cashierName', verified_member_name,
      'cashierMemberId', verified_member_id,
      'cashShiftId', target_shift_id,
      'taxRate', configured_tax_rate,
      'roundingAdjustment', coalesce(recorded_rounding_adjustment, 0)
    )
  where transaction_row.id = inserted_transaction_id;

  perform app.allocate_transaction_discount(inserted_transaction_id);
  return inserted_transaction_id;
end;
$$;

-- Outer return wrapper, pre-S1 (20261009000000).
create or replace function public.process_pos_return(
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

revoke all on function public.record_offline_transaction_base(jsonb, text) from public, anon, authenticated;
revoke all on function public.record_offline_transaction_branch_unscoped(jsonb, text) from public, anon, authenticated;
revoke all on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) from public;
grant execute on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) to anon, authenticated;

-- Optional, only if the audit trail is deliberately being discarded:
-- drop index if exists public.idx_transactions_late_shift_sync;
-- alter table public.transactions drop column if exists late_shift_sync;
-- drop index if exists public.idx_transaction_returns_store_client_return;
-- alter table public.transaction_returns drop column if exists client_return_id;
