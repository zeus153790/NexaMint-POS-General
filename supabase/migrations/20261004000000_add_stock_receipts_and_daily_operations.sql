-- Daily operations: auditable receiving with a supplier reference and a
-- server-calculated weighted average product cost. This builds on the branch
-- inventory wrappers introduced in 20261003000000.

alter table public.inventory_movements
  add column if not exists unit_cost numeric(14, 2),
  add column if not exists reference text;

update public.inventory_movements movement_row
set unit_cost = product_row.cost
from public.products product_row
where movement_row.product_id = product_row.id
  and movement_row.store_id = product_row.store_id
  and movement_row.unit_cost is null;

create index if not exists idx_inventory_movements_store_reference
  on public.inventory_movements (store_id, reference)
  where reference is not null;

create or replace function public.receive_stock_with_cost(
  target_store_id uuid,
  target_product_id uuid,
  target_branch_id uuid default null,
  received_quantity numeric default null,
  received_unit_cost numeric default null,
  receipt_reference text default null,
  receipt_note text default null,
  movement_id uuid default null
)
returns table (
  inventory_movement_id uuid,
  quantity_after numeric,
  weighted_unit_cost numeric
)
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_branch_id uuid;
  receipt_movement_id uuid := coalesce(movement_id, extensions.gen_random_uuid());
  existing_store_id uuid;
  existing_product_id uuid;
  existing_quantity_after numeric;
  current_stock numeric;
  current_cost numeric;
  next_cost numeric;
  normalized_reference text := nullif(btrim(coalesce(receipt_reference, '')), '');
  normalized_note text := nullif(btrim(coalesce(receipt_note, '')), '');
begin
  if target_store_id is null or target_product_id is null then
    raise exception 'Stock receipt is missing its shop or product';
  end if;

  if not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can receive stock';
  end if;

  if received_quantity is null or received_quantity <= 0 then
    raise exception 'Received quantity must be greater than zero';
  end if;

  if received_unit_cost is null or received_unit_cost < 0 then
    raise exception 'Received unit cost must be zero or greater';
  end if;

  if normalized_reference is not null and length(normalized_reference) > 120 then
    raise exception 'Receipt reference must be 120 characters or fewer';
  end if;

  if normalized_note is not null and length(normalized_note) > 500 then
    raise exception 'Receipt note must be 500 characters or fewer';
  end if;

  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);
  perform pg_advisory_xact_lock(hashtext(target_store_id::text || ':' || target_product_id::text));

  select movement_row.store_id, movement_row.product_id, movement_row.quantity_after
  into existing_store_id, existing_product_id, existing_quantity_after
  from public.inventory_movements movement_row
  where movement_row.id = receipt_movement_id;

  if found then
    if existing_store_id <> target_store_id or existing_product_id <> target_product_id then
      raise exception 'Stock receipt id belongs to another record';
    end if;

    select product_row.cost
    into current_cost
    from public.products product_row
    where product_row.id = target_product_id
      and product_row.store_id = target_store_id;

    return query select receipt_movement_id, existing_quantity_after, coalesce(current_cost, 0);
    return;
  end if;

  select product_row.stock, product_row.cost
  into current_stock, current_cost
  from public.products product_row
  where product_row.id = target_product_id
    and product_row.store_id = target_store_id
  for update;

  if not found then
    raise exception 'Product does not belong to this shop';
  end if;

  next_cost := round(
    ((coalesce(current_stock, 0) * coalesce(current_cost, 0)) + (received_quantity * received_unit_cost))
      / nullif(coalesce(current_stock, 0) + received_quantity, 0),
    2
  );

  update public.products product_row
  set cost = next_cost,
      updated_at = now()
  where product_row.id = target_product_id
    and product_row.store_id = target_store_id;

  perform set_config('app.nexamint_branch_id', resolved_branch_id::text, true);
  perform public.record_inventory_movement(
    jsonb_build_object(
      'id', receipt_movement_id,
      'storeId', target_store_id,
      'branchId', resolved_branch_id,
      'productId', target_product_id,
      'movementType', 'receive',
      'quantityChange', received_quantity,
      'reason', coalesce(normalized_note, 'Stock received')
    )
  );

  update public.inventory_movements movement_row
  set unit_cost = received_unit_cost,
      reference = normalized_reference
  where movement_row.id = receipt_movement_id
  returning movement_row.quantity_after into existing_quantity_after;

  return query select receipt_movement_id, existing_quantity_after, next_cost;
end;
$$;

revoke all on function public.receive_stock_with_cost(uuid, uuid, uuid, numeric, numeric, text, text, uuid) from public;
grant execute on function public.receive_stock_with_cost(uuid, uuid, uuid, numeric, numeric, text, text, uuid) to authenticated;
