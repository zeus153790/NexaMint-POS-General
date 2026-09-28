-- Returns are a manager-controlled till action. They are linked to the source
-- receipt, cannot exceed quantities already sold, and are assigned to the
-- manager's open cash shift so cash reconciliation remains correct.

create table if not exists public.transaction_returns (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  original_transaction_id uuid not null references public.transactions(id) on delete restrict,
  return_transaction_id uuid not null references public.transactions(id) on delete restrict,
  member_id uuid references public.store_members(id) on delete set null,
  reason text not null,
  refund_method text not null check (refund_method in ('cash', 'kbzpay', 'wavepay', 'bank_transfer')),
  created_at timestamptz not null default now(),
  unique (return_transaction_id)
);

create table if not exists public.transaction_return_items (
  id uuid primary key default gen_random_uuid(),
  return_id uuid not null references public.transaction_returns(id) on delete cascade,
  original_transaction_item_id uuid not null references public.transaction_items(id) on delete restrict,
  return_transaction_item_id uuid not null references public.transaction_items(id) on delete restrict,
  quantity numeric(14, 3) not null check (quantity > 0),
  restocked boolean not null default true,
  created_at timestamptz not null default now(),
  unique (return_id, original_transaction_item_id)
);

create index if not exists idx_transaction_returns_store_original
  on public.transaction_returns (store_id, original_transaction_id, created_at desc);

create index if not exists idx_transaction_return_items_original
  on public.transaction_return_items (original_transaction_item_id);

create or replace function app.manager_terminal_shift(
  target_store_id uuid,
  terminal_token text
)
returns table (
  device_id uuid,
  member_id uuid,
  member_name text,
  shift_id uuid
)
language sql
stable
security definer
set search_path = public
as $$
  select
    identity_row.device_id,
    identity_row.member_id,
    identity_row.member_name,
    shift.id
  from app.cashier_terminal_identity(target_store_id, terminal_token) as identity_row
  join public.cash_shifts shift
    on shift.store_id = target_store_id
    and shift.device_id = identity_row.device_id
    and shift.member_id = identity_row.member_id
    and shift.status = 'open'
  where identity_row.member_role = 'manager'
  limit 1;
$$;

create or replace function public.get_returnable_transaction(
  target_store_id uuid,
  receipt_number text,
  terminal_token text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  manager_shift record;
  sale public.transactions%rowtype;
  normalized_receipt text := nullif(btrim(coalesce(receipt_number, '')), '');
begin
  select *
  into manager_shift
  from app.manager_terminal_shift(target_store_id, terminal_token);

  if manager_shift.shift_id is null then
    raise exception 'A manager PIN and open manager cash shift are required for returns';
  end if;

  if normalized_receipt is null then
    raise exception 'Enter a receipt number';
  end if;

  select transaction_row.*
  into sale
  from public.transactions transaction_row
  where transaction_row.store_id = target_store_id
    and transaction_row.status = 'completed'
    and coalesce(transaction_row.metadata ->> 'source', '') <> 'return'
    and (
      transaction_row.transaction_number = normalized_receipt
      or transaction_row.local_id = normalized_receipt
    )
  order by transaction_row.created_at desc
  limit 1;

  if sale.id is null then
    raise exception 'Completed receipt was not found in this shop';
  end if;

  return jsonb_build_object(
    'id', sale.id,
    'transactionNumber', sale.transaction_number,
    'createdAt', sale.created_at,
    'cashierName', coalesce(sale.metadata ->> 'cashierName', 'Cashier'),
    'total', sale.total,
    'paymentMethod', coalesce((
      select payment.method
      from public.payments payment
      where payment.transaction_id = sale.id
      order by payment.paid_at asc
      limit 1
    ), 'cash'),
    'items', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', item.id,
          'productName', item.product_name,
          'sku', coalesce(item.sku, ''),
          'quantity', item.quantity,
          'availableQuantity', greatest(item.quantity - coalesce(returned.quantity, 0), 0),
          'unitPrice', case when item.quantity = 0 then 0 else round(item.line_total / item.quantity, 2) end,
          'productId', item.product_id,
          'canRestock', item.product_id is not null
        )
        order by item.created_at, item.id
      )
      from public.transaction_items item
      left join lateral (
        select coalesce(sum(return_item.quantity), 0) as quantity
        from public.transaction_return_items return_item
        join public.transaction_returns return_row on return_row.id = return_item.return_id
        join public.transactions return_transaction on return_transaction.id = return_row.return_transaction_id
        where return_item.original_transaction_item_id = item.id
          and return_transaction.status = 'completed'
      ) returned on true
      where item.transaction_id = sale.id
    ), '[]'::jsonb)
  );
end;
$$;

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
  manager_shift record;
  original_sale public.transactions%rowtype;
  original_item public.transaction_items%rowtype;
  created_return public.transactions%rowtype;
  created_return_item public.transaction_items%rowtype;
  return_record_id uuid;
  input_line jsonb;
  original_item_id uuid;
  requested_quantity numeric(14, 3);
  previously_returned numeric(14, 3);
  should_restock boolean;
  returned_merchandise numeric(14, 2) := 0;
  returned_cost numeric(14, 2) := 0;
  original_net_merchandise numeric(14, 2) := 0;
  returned_tax numeric(14, 2) := 0;
  returned_total numeric(14, 2) := 0;
  next_stock numeric(14, 3);
  completed_line_count integer := 0;
  seen_item_ids uuid[] := array[]::uuid[];
  normalized_method text := lower(btrim(coalesce(refund_method, '')));
  normalized_reason text := nullif(btrim(coalesce(return_reason, '')), '');
begin
  select *
  into manager_shift
  from app.manager_terminal_shift(target_store_id, terminal_token);

  if manager_shift.shift_id is null then
    raise exception 'A manager PIN and open manager cash shift are required for returns';
  end if;

  if normalized_reason is null then
    raise exception 'Enter a reason for this return';
  end if;

  if normalized_method not in ('cash', 'kbzpay', 'wavepay', 'bank_transfer') then
    raise exception 'Choose a supported refund method';
  end if;

  if jsonb_typeof(return_lines) <> 'array' or jsonb_array_length(return_lines) = 0 then
    raise exception 'Choose at least one line to return';
  end if;

  select transaction_row.*
  into original_sale
  from public.transactions transaction_row
  where transaction_row.id = original_transaction_id
    and transaction_row.store_id = target_store_id
    and transaction_row.status = 'completed'
    and coalesce(transaction_row.metadata ->> 'source', '') <> 'return'
  for update;

  if original_sale.id is null then
    raise exception 'Completed source receipt was not found in this shop';
  end if;

  select coalesce(sum(item.line_total), 0)
  into original_net_merchandise
  from public.transaction_items item
  where item.transaction_id = original_sale.id;

  insert into public.transactions (
    store_id,
    member_id,
    cash_shift_id,
    local_id,
    transaction_number,
    status,
    subtotal,
    discount,
    tax,
    total,
    metadata
  )
  values (
    target_store_id,
    manager_shift.member_id,
    manager_shift.shift_id,
    'return-' || gen_random_uuid()::text,
    'RET-' || to_char(now(), 'YYMMDDHH24MISSMS') || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6)),
    'completed',
    0,
    0,
    0,
    0,
    jsonb_build_object(
      'source', 'return',
      'originalTransactionId', original_sale.id,
      'originalTransactionNumber', original_sale.transaction_number,
      'cashierName', manager_shift.member_name,
      'cashierMemberId', manager_shift.member_id,
      'cashShiftId', manager_shift.shift_id,
      'returnReason', normalized_reason
    )
  )
  returning * into created_return;

  insert into public.transaction_returns (
    store_id,
    original_transaction_id,
    return_transaction_id,
    member_id,
    reason,
    refund_method
  )
  values (
    target_store_id,
    original_sale.id,
    created_return.id,
    manager_shift.member_id,
    normalized_reason,
    normalized_method
  )
  returning id into return_record_id;

  for input_line in select value from jsonb_array_elements(return_lines)
  loop
    if coalesce(input_line ->> 'originalTransactionItemId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'A return line has an invalid source item';
    end if;
    original_item_id := (input_line ->> 'originalTransactionItemId')::uuid;

    if original_item_id = any(seen_item_ids) then
      raise exception 'A receipt line can only be returned once per transaction';
    end if;
    seen_item_ids := array_append(seen_item_ids, original_item_id);

    begin
      requested_quantity := (input_line ->> 'quantity')::numeric;
    exception when invalid_text_representation then
      raise exception 'Return quantity must be a number';
    end;

    if requested_quantity is null or requested_quantity <= 0 then
      raise exception 'Return quantity must be greater than zero';
    end if;

    select item.*
    into original_item
    from public.transaction_items item
    where item.id = original_item_id
      and item.transaction_id = original_sale.id
      and item.store_id = target_store_id
    for update;

    if original_item.id is null then
      raise exception 'A return line does not belong to the source receipt';
    end if;

    select coalesce(sum(return_item.quantity), 0)
    into previously_returned
    from public.transaction_return_items return_item
    join public.transaction_returns return_row on return_row.id = return_item.return_id
    join public.transactions return_transaction on return_transaction.id = return_row.return_transaction_id
    where return_item.original_transaction_item_id = original_item.id
      and return_transaction.status = 'completed';

    if requested_quantity > original_item.quantity - previously_returned then
      raise exception 'Return quantity exceeds the remaining quantity on this receipt';
    end if;

    should_restock := case
      when input_line ? 'restock' then coalesce((input_line ->> 'restock')::boolean, false)
      else original_item.product_id is not null
    end;

    if should_restock and original_item.product_id is null then
      raise exception 'This manual item cannot be returned to stock';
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
      created_return.id,
      original_item.product_id,
      original_item.variant_id,
      original_item.counter_id,
      original_item.product_name,
      original_item.sku,
      original_item.unit_price,
      -requested_quantity,
      -round(original_item.line_total / nullif(original_item.quantity, 0) * requested_quantity, 2),
      -round(original_item.line_cost / nullif(original_item.quantity, 0) * requested_quantity, 2),
      0,
      original_item.batch_number,
      original_item.serial_number,
      original_item.warranty_months
    )
    returning * into created_return_item;

    update public.transaction_items
    set gross_profit = line_total - line_cost
    where id = created_return_item.id
    returning * into created_return_item;

    insert into public.transaction_return_items (
      return_id,
      original_transaction_item_id,
      return_transaction_item_id,
      quantity,
      restocked
    )
    values (
      return_record_id,
      original_item.id,
      created_return_item.id,
      requested_quantity,
      should_restock
    );

    returned_merchandise := returned_merchandise + abs(created_return_item.line_total);
    returned_cost := returned_cost + abs(created_return_item.line_cost);
    completed_line_count := completed_line_count + 1;

    if should_restock then
      update public.products product_row
      set stock = product_row.stock + requested_quantity,
          updated_at = now()
      where product_row.id = original_item.product_id
        and product_row.store_id = target_store_id
      returning stock into next_stock;

      if next_stock is null then
        raise exception 'The returned product no longer belongs to this shop';
      end if;

      if original_item.variant_id is not null then
        update public.product_variants variant_row
        set stock = variant_row.stock + requested_quantity
        where variant_row.id = original_item.variant_id
          and variant_row.store_id = target_store_id;
      end if;

      insert into public.inventory_movements (
        store_id,
        product_id,
        variant_id,
        member_id,
        movement_type,
        quantity_change,
        quantity_after,
        reason
      )
      values (
        target_store_id,
        original_item.product_id,
        original_item.variant_id,
        manager_shift.member_id,
        'return',
        requested_quantity,
        next_stock,
        'Receipt return ' || original_sale.transaction_number
      );
    end if;
  end loop;

  if completed_line_count = 0 or returned_merchandise <= 0 then
    raise exception 'Choose at least one return quantity';
  end if;

  returned_tax := case
    when original_net_merchandise > 0 then round(coalesce(original_sale.tax, 0) * returned_merchandise / original_net_merchandise, 2)
    else 0
  end;
  returned_total := returned_merchandise + returned_tax;

  update public.transactions
  set
    subtotal = -returned_merchandise,
    tax = -returned_tax,
    total = -returned_total,
    metadata = metadata || jsonb_build_object(
      'refundMethod', normalized_method,
      'refundAmount', returned_total,
      'restockedCost', returned_cost
    )
  where id = created_return.id;

  insert into public.payments (
    store_id,
    transaction_id,
    method,
    amount,
    status,
    metadata
  )
  values (
    target_store_id,
    created_return.id,
    normalized_method,
    -returned_total,
    'completed',
    jsonb_build_object('source', 'return', 'originalTransactionId', original_sale.id)
  );

  return jsonb_build_object(
    'id', created_return.id,
    'transactionNumber', created_return.transaction_number,
    'refundAmount', returned_total,
    'refundMethod', normalized_method,
    'restockedCost', returned_cost
  );
end;
$$;

alter table public.transaction_returns enable row level security;
alter table public.transaction_return_items enable row level security;

revoke all on table public.transaction_returns from anon, authenticated;
revoke all on table public.transaction_return_items from anon, authenticated;

revoke all on function app.manager_terminal_shift(uuid, text) from public;
revoke all on function public.get_returnable_transaction(uuid, text, text) from public;
revoke all on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) from public;

grant execute on function public.get_returnable_transaction(uuid, text, text) to anon, authenticated;
grant execute on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) to anon, authenticated;
