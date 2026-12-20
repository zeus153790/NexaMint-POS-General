-- U3 Owner daily ops (audit 2026-12-20): multi-line receiving, expiry
-- lots with FEFO, CSV price updates, report splits.
--
-- Expiry design: real lot tracking on the existing public.stock_items
-- table (branch-scoped since 20261003000000, previously unused). Each
-- received line carrying an expiry date and/or batch number creates a
-- lot; branch_inventory stays the stock truth and lots are an overlay.
-- Stock received before lot tracking is the untracked pool
-- (branch stock - lot quantities) and always sells. Sales deplete lots
-- FEFO (earliest expiry first) inside the sale transaction and stamp
-- the batch sold. Expired-lot units block the sale unless the shop
-- policy is manager_override, the seller is a manager, and the payload
-- explicitly names the product; overrides are audit-logged.
--
-- Apply AFTER U1 (20261220150000) and U2 (20261220160000): the sale
-- wrapper below is the U2 body plus the marked U3 guard/FEFO blocks.
-- Frontend is tolerant pre-migration: receiving without expiry falls
-- back to per-line queueing, expiry capture and lot write-off stay
-- queued with a clear error instead of silently losing dates, price
-- updates fall back to per-product queued updates, report splits show
-- an unavailable note. Idempotent: safe to re-run.

-- ------------------------------------------------------------ settings
alter table public.stores
  add column if not exists expiry_alert_days integer not null default 30,
  add column if not exists expired_sale_policy text not null default 'block';
alter table public.stores drop constraint if exists stores_expiry_alert_days_check;
alter table public.stores add constraint stores_expiry_alert_days_check
  check (expiry_alert_days between 1 and 365);
alter table public.stores drop constraint if exists stores_expired_sale_policy_check;
alter table public.stores add constraint stores_expired_sale_policy_check
  check (expired_sale_policy in ('block', 'manager_override'));

-- ---------------------------------------------------------------- lots
alter table public.stock_items
  add column if not exists unit_cost numeric(14, 2),
  add column if not exists supplier_id uuid references public.suppliers(id) on delete set null,
  add column if not exists received_movement_id uuid,
  add column if not exists updated_at timestamptz not null default now();
create unique index if not exists idx_stock_items_received_movement
  on public.stock_items (received_movement_id) where received_movement_id is not null;
create index if not exists idx_stock_items_expiry
  on public.stock_items (store_id, branch_id, expiry_date)
  where quantity > 0 and expiry_date is not null;

create or replace function app.product_lots_json(
  target_store_id uuid,
  target_branch_id uuid,
  target_product_id uuid,
  include_cost boolean
)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'id', lot.id,
    'batchNumber', lot.batch_number,
    'expiryDate', lot.expiry_date,
    'quantity', lot.quantity,
    'branchId', lot.branch_id,
    'unitCost', case when include_cost then lot.unit_cost end,
    'supplierName', supplier_row.name,
    'receivedAt', lot.created_at
  )) order by lot.expiry_date asc nulls last, lot.created_at asc), '[]'::jsonb)
  from public.stock_items lot
  left join public.suppliers supplier_row on supplier_row.id = lot.supplier_id
  where lot.store_id = target_store_id
    and lot.branch_id = target_branch_id
    and lot.product_id = target_product_id
    and lot.quantity > 0;
$$;
revoke all on function app.product_lots_json(uuid, uuid, uuid, boolean) from public, anon, authenticated;

-- ------------------------------------------------- catalog with lots
-- Bodies from 20261220130000 (S4) plus lots + expiry settings columns.
drop function if exists public.get_owner_catalog(uuid, uuid);
create function public.get_owner_catalog(
  target_store_id uuid,
  target_branch_id uuid
)
returns table (
  id uuid, store_id uuid, branch_id uuid, counter_id uuid, name text,
  name_mm text, sku text, barcode text, qr_code text, price numeric,
  cost numeric, stock numeric, low_stock_threshold numeric,
  tracking_modes text[], custom_fields jsonb, is_active boolean,
  lots jsonb, expiry_alert_days integer, expired_sale_policy text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_branch_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Catalog access denied';
  end if;
  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);
  return query
  select
    product_row.id, product_row.store_id, resolved_branch_id,
    product_row.counter_id, product_row.name, product_row.name_mm,
    product_row.sku, product_row.barcode, product_row.qr_code,
    product_row.price, product_row.cost,
    coalesce(inventory.quantity, 0), product_row.low_stock_threshold,
    product_row.tracking_modes, product_row.custom_fields, product_row.is_active,
    app.product_lots_json(target_store_id, resolved_branch_id, product_row.id, true),
    store_row.expiry_alert_days, store_row.expired_sale_policy
  from public.products product_row
  join public.stores store_row on store_row.id = product_row.store_id
  left join public.branch_inventory inventory
    on inventory.branch_id = resolved_branch_id
    and inventory.product_id = product_row.id
  where product_row.store_id = target_store_id
    and product_row.is_active = true
  order by product_row.created_at desc, product_row.id desc;
end;
$$;

drop function if exists public.get_terminal_catalog(uuid, text);
create function public.get_terminal_catalog(
  target_store_id uuid,
  terminal_token text
)
returns table (
  id uuid, store_id uuid, branch_id uuid, counter_id uuid, name text,
  name_mm text, sku text, barcode text, qr_code text, price numeric,
  cost numeric, stock numeric, low_stock_threshold numeric,
  tracking_modes text[], custom_fields jsonb, is_active boolean,
  lots jsonb, expiry_alert_days integer, expired_sale_policy text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  terminal_identity record;
begin
  select * into terminal_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);
  if terminal_identity.device_id is null then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;
  return query
  select
    product_row.id, product_row.store_id, terminal_identity.branch_id,
    product_row.counter_id, product_row.name, product_row.name_mm,
    product_row.sku, product_row.barcode, product_row.qr_code,
    product_row.price, 0::numeric,
    coalesce(inventory.quantity, 0), product_row.low_stock_threshold,
    product_row.tracking_modes,
    jsonb_strip_nulls(jsonb_build_object(
      'category', product_row.custom_fields ->> 'category',
      'color', product_row.custom_fields ->> 'color',
      'unitLabel', product_row.custom_fields ->> 'unitLabel',
      'shelfCode', product_row.custom_fields ->> 'shelfCode'
    )),
    product_row.is_active,
    -- Terminal lots carry no unit cost (cashier cost-leak rule).
    app.product_lots_json(target_store_id, terminal_identity.branch_id, product_row.id, false),
    store_row.expiry_alert_days, store_row.expired_sale_policy
  from public.products product_row
  join public.stores store_row on store_row.id = product_row.store_id
  left join public.branch_inventory inventory
    on inventory.branch_id = terminal_identity.branch_id
    and inventory.product_id = product_row.id
  where product_row.store_id = target_store_id
    and product_row.is_active = true
  order by product_row.created_at desc, product_row.id desc;
end;
$$;

revoke all on function public.get_owner_catalog(uuid, uuid) from public, anon;
revoke all on function public.get_terminal_catalog(uuid, text) from public;
grant execute on function public.get_owner_catalog(uuid, uuid) to authenticated;
grant execute on function public.get_terminal_catalog(uuid, text) to anon, authenticated;

-- ------------------------------------------- multi-line receiving
create or replace function public.receive_stock_batch(
  target_store_id uuid,
  target_branch_id uuid default null,
  target_supplier_id uuid default null,
  receipt_reference text default null,
  receipt_note text default null,
  lines jsonb default '[]'::jsonb
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_branch_id uuid;
  line_count integer;
  existing_count integer;
  line_row record;
  receipt_result record;
  lot_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can receive stock';
  end if;
  if target_supplier_id is not null and not exists (
    select 1 from public.suppliers supplier_row
    where supplier_row.id = target_supplier_id
      and supplier_row.store_id = target_store_id
      and supplier_row.is_active = true
  ) then
    raise exception 'Supplier does not belong to this active store';
  end if;
  line_count := coalesce(jsonb_array_length(lines), 0);
  if line_count < 1 or line_count > 200 then
    raise exception 'A stock receipt needs between 1 and 200 lines';
  end if;

  -- Idempotency: a retried batch whose movements all exist is a no-op;
  -- a partially-existing batch is a conflict, never a silent double.
  select count(*) into existing_count
  from jsonb_array_elements(lines) as entry
  join public.inventory_movements movement_row
    on movement_row.id = (entry ->> 'movementId')::uuid
   and movement_row.store_id = target_store_id;
  if existing_count = line_count then
    return line_count;
  elsif existing_count > 0 then
    raise exception 'Part of this stock receipt was already recorded';
  end if;

  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);

  for line_row in
    select
      (entry ->> 'movementId')::uuid as movement_id,
      (entry ->> 'productId')::uuid as product_id,
      nullif(entry ->> 'quantity', '')::numeric as quantity,
      nullif(entry ->> 'unitCost', '')::numeric as unit_cost,
      nullif(entry ->> 'expiryDate', '')::date as expiry_date,
      nullif(btrim(coalesce(entry ->> 'batchNumber', '')), '') as batch_number
    from jsonb_array_elements(lines) as entry
  loop
    if line_row.movement_id is null or line_row.product_id is null
      or line_row.quantity is null or line_row.quantity <= 0
      or line_row.unit_cost is null or line_row.unit_cost < 0 then
      raise exception 'Every receipt line needs a product, positive quantity, and valid unit cost';
    end if;
    if line_row.batch_number is not null and length(line_row.batch_number) > 80 then
      raise exception 'Batch number must be 80 characters or fewer';
    end if;

    select * into receipt_result
    from public.receive_stock_with_supplier(
      target_store_id, line_row.product_id, resolved_branch_id,
      line_row.quantity, line_row.unit_cost,
      receipt_reference, receipt_note,
      line_row.movement_id, target_supplier_id
    );

    if line_row.expiry_date is not null or line_row.batch_number is not null then
      insert into public.stock_items (
        store_id, branch_id, product_id, batch_number, expiry_date,
        quantity, status, unit_cost, supplier_id, received_movement_id
      ) values (
        target_store_id, resolved_branch_id, line_row.product_id,
        line_row.batch_number, line_row.expiry_date,
        line_row.quantity, 'available', line_row.unit_cost,
        target_supplier_id, line_row.movement_id
      )
      on conflict (received_movement_id) where received_movement_id is not null
      do nothing
      returning id into lot_id;
      if lot_id is not null then
        update public.inventory_movements movement_row
        set stock_item_id = lot_id
        where movement_row.id = line_row.movement_id
          and movement_row.store_id = target_store_id;
      end if;
    end if;
  end loop;

  perform app.log_pos_audit(
    target_store_id, resolved_branch_id, 'stock_received_batch',
    'inventory', null, receipt_reference, null,
    jsonb_build_object('lines', line_count, 'supplierId', target_supplier_id)
  );
  return line_count;
end;
$$;
revoke all on function public.receive_stock_batch(uuid, uuid, uuid, text, text, jsonb) from public, anon;
grant execute on function public.receive_stock_batch(uuid, uuid, uuid, text, text, jsonb) to authenticated;

-- ------------------------------------------------ lot write-off
create or replace function public.write_off_stock_lot(
  target_store_id uuid,
  target_lot_id uuid,
  write_off_quantity numeric,
  write_off_reason text,
  movement_id uuid default null
)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  lot_row public.stock_items%rowtype;
  resolved_movement_id uuid := coalesce(movement_id, extensions.gen_random_uuid());
  existing_after numeric;
  quantity_after numeric;
  normalized_reason text := btrim(coalesce(write_off_reason, ''));
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can write off stock';
  end if;
  if write_off_quantity is null or write_off_quantity <= 0 then
    raise exception 'Write-off quantity must be greater than zero';
  end if;
  if length(normalized_reason) < 1 or length(normalized_reason) > 500 then
    raise exception 'A write-off reason is required';
  end if;

  select movement_row.quantity_after into existing_after
  from public.inventory_movements movement_row
  where movement_row.id = resolved_movement_id
    and movement_row.store_id = target_store_id;
  if found then
    return existing_after;
  end if;

  select * into lot_row
  from public.stock_items lot
  where lot.id = target_lot_id and lot.store_id = target_store_id
  for update;
  if lot_row.id is null then
    raise exception 'Stock lot was not found in this shop';
  end if;
  if write_off_quantity > lot_row.quantity then
    raise exception 'Write-off quantity is more than this lot holds';
  end if;

  quantity_after := public.record_inventory_movement(jsonb_build_object(
    'id', resolved_movement_id,
    'storeId', target_store_id,
    'branchId', lot_row.branch_id,
    'productId', lot_row.product_id,
    'movementType', 'adjustment',
    'quantityChange', -write_off_quantity,
    'reason', normalized_reason
  ));

  update public.stock_items lot
  set quantity = lot.quantity - write_off_quantity,
      status = case
        when lot.quantity - write_off_quantity > 0 then lot.status
        when normalized_reason ilike '%expir%' then 'expired'
        when normalized_reason ilike '%damag%' then 'damaged'
        else 'sold'
      end,
      updated_at = now()
  where lot.id = target_lot_id;

  update public.inventory_movements movement_row
  set stock_item_id = target_lot_id
  where movement_row.id = resolved_movement_id
    and movement_row.store_id = target_store_id;

  perform app.log_pos_audit(
    target_store_id, lot_row.branch_id, 'stock_lot_written_off',
    'stock_lot', target_lot_id, normalized_reason,
    jsonb_build_object('quantity', lot_row.quantity, 'expiryDate', lot_row.expiry_date),
    jsonb_build_object('quantity', lot_row.quantity - write_off_quantity)
  );
  return quantity_after;
end;
$$;
revoke all on function public.write_off_stock_lot(uuid, uuid, numeric, text, uuid) from public, anon;
grant execute on function public.write_off_stock_lot(uuid, uuid, numeric, text, uuid) to authenticated;

-- ------------------------------------------------ expiry settings
create or replace function public.update_store_expiry_settings(
  target_store_id uuid,
  expiry_alert_days integer,
  expired_sale_policy text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can change expiry settings';
  end if;
  if expiry_alert_days is null or expiry_alert_days < 1 or expiry_alert_days > 365 then
    raise exception 'Expiry alert days must be between 1 and 365';
  end if;
  if expired_sale_policy not in ('block', 'manager_override') then
    raise exception 'Expired sale policy is invalid';
  end if;
  update public.stores store_row
  set expiry_alert_days = update_store_expiry_settings.expiry_alert_days,
      expired_sale_policy = update_store_expiry_settings.expired_sale_policy
  where store_row.id = target_store_id;
  perform app.log_pos_audit(
    target_store_id, null, 'expiry_settings_updated', 'store', target_store_id, null, null,
    jsonb_build_object('alertDays', expiry_alert_days, 'policy', expired_sale_policy)
  );
  return true;
end;
$$;
revoke all on function public.update_store_expiry_settings(uuid, integer, text) from public, anon;
grant execute on function public.update_store_expiry_settings(uuid, integer, text) to authenticated;

-- ------------------------------------------- bulk price updates
-- Price/cost only: stock is excluded by construction. Duplicate rows
-- for one product resolve last-wins, matching the CSV preview.
create or replace function public.bulk_update_product_prices(
  target_store_id uuid,
  updates jsonb
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  updated_count integer;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can update prices';
  end if;
  if coalesce(jsonb_array_length(updates), 0) < 1
    or jsonb_array_length(updates) > 5000 then
    raise exception 'Price updates need between 1 and 5000 rows';
  end if;
  if exists (
    select 1 from jsonb_array_elements(updates) as entry
    where nullif(entry ->> 'price', '')::numeric is null
      or nullif(entry ->> 'price', '')::numeric < 0
      or (entry ->> 'cost' is not null and nullif(entry ->> 'cost', '')::numeric < 0)
  ) then
    raise exception 'Every price update needs a valid price and cost';
  end if;

  with deduped as (
    select distinct on ((entry.value ->> 'productId')::uuid)
      (entry.value ->> 'productId')::uuid as product_id,
      nullif(entry.value ->> 'price', '')::numeric as price,
      nullif(entry.value ->> 'cost', '')::numeric as cost
    from jsonb_array_elements(updates) with ordinality as entry(value, ordinality)
    order by (entry.value ->> 'productId')::uuid, entry.ordinality desc
  ), applied as (
    update public.products product_row
    set price = deduped.price,
        cost = coalesce(deduped.cost, product_row.cost),
        updated_at = now()
    from deduped
    where product_row.id = deduped.product_id
      and product_row.store_id = target_store_id
    returning product_row.id
  )
  select count(*) into updated_count from applied;

  perform app.log_pos_audit(
    target_store_id, null, 'bulk_price_update', 'products', null, null, null,
    jsonb_build_object('updated', updated_count)
  );
  return updated_count;
end;
$$;
revoke all on function public.bulk_update_product_prices(uuid, jsonb) from public, anon;
grant execute on function public.bulk_update_product_prices(uuid, jsonb) to authenticated;

-- ------------------------------------------------ report splits
create or replace function public.get_report_splits(
  target_store_id uuid,
  start_date date,
  end_date date,
  target_branch_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  payment_rows jsonb;
  cashier_rows jsonb;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not (app.store_has_module(target_store_id, 'reports')
      or app.store_has_module(target_store_id, 'profit_loss_reports')) then
    raise exception 'Owner access to report splits is required';
  end if;
  if start_date is null or end_date is null or start_date > end_date then
    raise exception 'Report date range is invalid';
  end if;

  select coalesce(jsonb_agg(row_data order by amount desc), '[]'::jsonb)
  into payment_rows
  from (
    select jsonb_build_object(
      'key', payment_row.method,
      'amount', sum(payment_row.amount),
      'count', count(distinct transaction_row.id)
    ) as row_data, sum(payment_row.amount) as amount
    from public.transactions transaction_row
    join public.payments payment_row
      on payment_row.transaction_id = transaction_row.id
      and payment_row.status = 'completed'
    where transaction_row.store_id = target_store_id
      and transaction_row.status = 'completed'
      and (transaction_row.created_at at time zone 'Asia/Yangon')::date between start_date and end_date
      and (target_branch_id is null or transaction_row.branch_id = target_branch_id)
    group by payment_row.method
  ) grouped;

  select coalesce(jsonb_agg(row_data order by amount desc), '[]'::jsonb)
  into cashier_rows
  from (
    select jsonb_build_object(
      'key', coalesce(member_row.name, transaction_row.metadata ->> 'cashierName', 'Unknown'),
      'amount', sum(transaction_row.total),
      'count', count(*)
    ) as row_data, sum(transaction_row.total) as amount
    from public.transactions transaction_row
    left join public.store_members member_row on member_row.id = transaction_row.member_id
    where transaction_row.store_id = target_store_id
      and transaction_row.status = 'completed'
      and (transaction_row.created_at at time zone 'Asia/Yangon')::date between start_date and end_date
      and (target_branch_id is null or transaction_row.branch_id = target_branch_id)
    group by coalesce(member_row.name, transaction_row.metadata ->> 'cashierName', 'Unknown')
  ) grouped;

  return jsonb_build_object('paymentMethods', payment_rows, 'cashiers', cashier_rows);
end;
$$;
revoke all on function public.get_report_splits(uuid, date, date, uuid) from public, anon;
grant execute on function public.get_report_splits(uuid, date, date, uuid) to authenticated;

-- ------------------------------------- sale wrapper: expiry + FEFO
-- Body from 20261220160000 (U2) with only the marked U3 changes.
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
        sum(coalesce(nullif(entry ->> 'quantity', '')::numeric, 0)) as quantity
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
        sum(coalesce(nullif(entry ->> 'quantity', '')::numeric, 0)) as quantity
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