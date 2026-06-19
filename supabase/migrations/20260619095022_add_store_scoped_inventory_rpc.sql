create or replace function public.record_inventory_movement(movement_payload jsonb)
returns numeric
language plpgsql
security invoker
set search_path = public
as $$
declare
  target_store_id uuid;
  target_product_id uuid;
  target_variant_id uuid;
  quantity_delta numeric;
  next_quantity numeric;
  mapped_type text;
begin
  target_store_id := nullif(movement_payload ->> 'storeId', '')::uuid;
  target_product_id := nullif(movement_payload ->> 'productId', '')::uuid;
  target_variant_id := nullif(movement_payload ->> 'variantId', '')::uuid;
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

  mapped_type := case coalesce(movement_payload ->> 'movementType', 'adjustment')
    when 'receive' then 'purchase'
    when 'sale' then 'sale'
    when 'return' then 'return'
    else 'adjustment'
  end;

  update public.products
  set
    stock = greatest(0, stock + quantity_delta),
    updated_at = now()
  where id = target_product_id
    and store_id = target_store_id
  returning stock into next_quantity;

  if next_quantity is null then
    raise exception 'Product not found for this store';
  end if;

  if target_variant_id is not null then
    update public.product_variants
    set stock = greatest(0, stock + quantity_delta)
    where id = target_variant_id
      and product_id = target_product_id
      and store_id = target_store_id;
  end if;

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
    mapped_type,
    quantity_delta,
    next_quantity,
    movement_payload ->> 'reason'
  );

  return next_quantity;
end;
$$;

revoke execute on function public.record_inventory_movement(jsonb) from public;
grant execute on function public.record_inventory_movement(jsonb) to authenticated;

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
  line_quantity numeric;
  line_unit_price numeric;
  line_unit_cost numeric;
  target_product_id uuid;
  target_variant_id uuid;
  next_stock numeric;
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
    line_quantity := coalesce(nullif(line_item ->> 'quantity', '')::numeric, 1);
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
      case
        when line_item ->> 'counterId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (line_item ->> 'counterId')::uuid
        else null
      end,
      coalesce(line_item ->> 'productName', 'Item'),
      line_item ->> 'sku',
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

    if target_product_id is not null then
      next_stock := null;

      update public.products
      set
        stock = greatest(0, stock - line_quantity),
        updated_at = now()
      where id = target_product_id
        and store_id = target_store_id
      returning stock into next_stock;

      if next_stock is not null then
        if target_variant_id is not null then
          update public.product_variants
          set stock = greatest(0, stock - line_quantity)
          where id = target_variant_id
            and product_id = target_product_id
            and store_id = target_store_id;
        end if;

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
      end if;
    end if;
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

revoke execute on function public.record_offline_transaction(jsonb) from public;
grant execute on function public.record_offline_transaction(jsonb) to authenticated;
