-- Checkout tax belongs to the store, not to a browser payload. Owners can set
-- a whole-MMK tax rate and cashier terminals can read it through their scoped
-- terminal session. The sale wrapper rejects totals that do not use it.

create or replace function public.get_store_checkout_settings(
  target_store_id uuid,
  terminal_token text default null
)
returns table (tax_rate numeric)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null then
    raise exception 'Store checkout settings require a store id';
  end if;

  if not app.can_manage_store_staff(target_store_id)
    and not app.can_use_cashier_terminal(target_store_id, terminal_token) then
    raise exception 'Checkout settings access denied';
  end if;

  return query
  select store.tax_rate
  from public.stores store
  where store.id = target_store_id;
end;
$$;

create or replace function public.update_store_checkout_settings(
  target_store_id uuid,
  tax_rate_value numeric
)
returns table (tax_rate numeric)
language plpgsql
security definer
set search_path = public
as $$
declare
  normalized_tax_rate numeric(6, 4);
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can update checkout settings';
  end if;

  if tax_rate_value is null or tax_rate_value < 0 or tax_rate_value > 1 then
    raise exception 'Tax rate must be between 0 and 100 percent';
  end if;

  normalized_tax_rate := round(tax_rate_value, 4);

  update public.stores store
  set
    tax_rate = normalized_tax_rate,
    updated_at = now()
  where store.id = target_store_id;

  if not found then
    raise exception 'Store was not found';
  end if;

  return query select normalized_tax_rate;
end;
$$;

create or replace function public.record_offline_transaction(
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

revoke all on function public.get_store_checkout_settings(uuid, text) from public;
revoke all on function public.update_store_checkout_settings(uuid, numeric) from public;
revoke all on function public.record_offline_transaction(jsonb, text) from public;
grant execute on function public.get_store_checkout_settings(uuid, text) to anon, authenticated;
grant execute on function public.update_store_checkout_settings(uuid, numeric) to authenticated;
grant execute on function public.record_offline_transaction(jsonb, text) to anon, authenticated;
