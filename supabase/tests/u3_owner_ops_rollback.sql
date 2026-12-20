-- Rollback for 20261220170000_u3_owner_daily_ops.sql.
-- WARNING: expiry lots in stock_items stay, but dropping the U3 columns
-- loses lot unit cost / supplier / receipt link and shop expiry
-- settings. Export stock_items first if needed. Catalogs return to the
-- S4 definitions (no lots), the sale wrapper returns to the U2
-- definition (expired stock becomes sellable again, FEFO depletion
-- stops), and multi-line receiving / price bulk / report splits RPCs
-- are removed. Frontend falls back to per-line receiving and
-- per-product price updates; queued expiry receipts will fail sync
-- until U3 is re-applied.
drop function if exists public.receive_stock_batch(uuid, uuid, uuid, text, text, jsonb);
drop function if exists public.write_off_stock_lot(uuid, uuid, numeric, text, uuid);
drop function if exists public.update_store_expiry_settings(uuid, integer, text);
drop function if exists public.bulk_update_product_prices(uuid, jsonb);
drop function if exists public.get_report_splits(uuid, date, date, uuid);

drop function if exists public.get_owner_catalog(uuid, uuid);
drop function if exists public.get_terminal_catalog(uuid, text);
create function public.get_owner_catalog(
  target_store_id uuid,
  target_branch_id uuid
)
returns table (
  id uuid, store_id uuid, branch_id uuid, counter_id uuid, name text,
  name_mm text, sku text, barcode text, qr_code text, price numeric,
  cost numeric, stock numeric, low_stock_threshold numeric,
  tracking_modes text[], custom_fields jsonb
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
    product_row.tracking_modes, product_row.custom_fields
  from public.products product_row
  left join public.branch_inventory inventory
    on inventory.branch_id = resolved_branch_id
    and inventory.product_id = product_row.id
  where product_row.store_id = target_store_id
    and product_row.is_active = true
  order by product_row.created_at desc, product_row.id desc;
end;
$$;

create function public.get_terminal_catalog(
  target_store_id uuid,
  terminal_token text
)
returns table (
  id uuid, store_id uuid, branch_id uuid, counter_id uuid, name text,
  name_mm text, sku text, barcode text, qr_code text, price numeric,
  cost numeric, stock numeric, low_stock_threshold numeric,
  tracking_modes text[], custom_fields jsonb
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
    ))
  from public.products product_row
  left join public.branch_inventory inventory
    on inventory.branch_id = terminal_identity.branch_id
    and inventory.product_id = product_row.id
  where product_row.store_id = target_store_id
    and product_row.is_active = true
  order by product_row.created_at desc, product_row.id desc;
end;
$$;

revoke all on function public.get_owner_catalog(uuid, uuid) from public;
revoke all on function public.get_terminal_catalog(uuid, text) from public;
grant execute on function public.get_owner_catalog(uuid, uuid) to authenticated;
grant execute on function public.get_terminal_catalog(uuid, text) to anon, authenticated;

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
  discount_approval_id uuid;
  discount_approval_manager_id uuid;
  discount_approval_manager_name text;
  shift_status_value text;
  shift_closed_at_value timestamptz;
  is_late_shift_sync boolean := false;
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

  perform app.allocate_transaction_discount(inserted_transaction_id);
  return inserted_transaction_id;
end;
$$;

drop function if exists app.product_lots_json(uuid, uuid, uuid, boolean);
alter table public.stock_items
  drop column if exists unit_cost,
  drop column if exists supplier_id,
  drop column if exists received_movement_id,
  drop column if exists updated_at;
alter table public.stores
  drop column if exists expiry_alert_days,
  drop column if exists expired_sale_policy;
