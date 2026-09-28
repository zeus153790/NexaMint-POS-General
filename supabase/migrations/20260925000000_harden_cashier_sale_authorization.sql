-- A cashier sale must be attributable to the exact terminal session and open
-- cash shift that created it. Browser payload fields are evidence only; this
-- wrapper resolves all authority from the session token on the server.

create or replace function app.cashier_terminal_identity(
  target_store_id uuid,
  terminal_token text
)
returns table (
  device_id uuid,
  member_id uuid,
  member_name text,
  member_role text
)
language sql
stable
security definer
set search_path = public
as $$
  select
    device.id,
    member.id,
    member.name,
    member.role
  from public.cashier_terminal_sessions session
  join public.cashier_terminal_devices device on device.id = session.device_id
  join public.platform_clients client on client.store_id = session.store_id
  join public.store_members member on member.id = session.member_id
  where session.store_id = target_store_id
    and session.token_hash = encode(extensions.digest(coalesce(terminal_token, ''), 'sha256'), 'hex')
    and session.expires_at > now()
    and session.revoked_at is null
    and device.is_active = true
    and device.revoked_at is null
    and client.is_active = true
    and (client.trial_ends_at is null or client.trial_ends_at >= now())
    and member.is_active = true
    and member.role in ('cashier', 'manager')
  limit 1;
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
  inserted_transaction_id uuid;
begin
  target_store_id := nullif(transaction_payload ->> 'storeId', '')::uuid;
  payload_local_id := nullif(btrim(coalesce(transaction_payload ->> 'localId', '')), '');

  if target_store_id is null then
    raise exception 'Transaction payload is missing storeId';
  end if;

  if terminal_token is not null and btrim(terminal_token) <> '' then
    select identity_row.device_id, identity_row.member_id, identity_row.member_name, identity_row.member_role
    into verified_device_id, verified_member_id, verified_member_name, verified_member_role
    from app.cashier_terminal_identity(target_store_id, terminal_token) identity_row;

    if verified_member_id is null then
      raise exception 'Cashier terminal session is invalid, expired, or does not belong to this shop';
    end if;

    -- Preserve idempotency after a shift has closed: a retry for an already
    -- recorded receipt returns its existing transaction instead of reopening it.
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

    inserted_transaction_id := public.record_offline_transaction_base(transaction_payload, terminal_token);

    update public.transactions
    set
      cash_shift_id = target_shift_id,
      member_id = verified_member_id,
      metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
        'cashierName', verified_member_name,
        'cashierMemberId', verified_member_id,
        'cashShiftId', target_shift_id
      )
    where id = inserted_transaction_id;
  else
    -- Authenticated owners and platform admins retain their existing verified
    -- access path. The trusted base function performs the same access check.
    if not app.can_access_store(target_store_id) then
      raise exception 'Store access denied';
    end if;

    inserted_transaction_id := public.record_offline_transaction_base(transaction_payload, null);
  end if;

  perform app.allocate_transaction_discount(inserted_transaction_id);
  return inserted_transaction_id;
end;
$$;

-- Scanner lookups must be unambiguous inside a shop. A code can appear in more
-- than one field on the same product, but never on two products or variants.
create or replace function app.assert_unique_product_scan_codes()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  candidate text;
begin
  foreach candidate in array array[
    nullif(lower(btrim(new.sku)), ''),
    nullif(lower(btrim(coalesce(new.barcode, ''))), ''),
    nullif(lower(btrim(coalesce(new.qr_code, ''))), '')
  ]
  loop
    continue when candidate is null;

    if exists (
      select 1
      from public.products product_row
      where product_row.store_id = new.store_id
        and product_row.id is distinct from new.id
        and candidate = any(array[
          lower(btrim(product_row.sku)),
          nullif(lower(btrim(coalesce(product_row.barcode, ''))), ''),
          nullif(lower(btrim(coalesce(product_row.qr_code, ''))), '')
        ])
    ) or exists (
      select 1
      from public.product_variants variant_row
      where variant_row.store_id = new.store_id
        and candidate = any(array[
          lower(btrim(variant_row.sku)),
          nullif(lower(btrim(coalesce(variant_row.barcode, ''))), '')
        ])
    ) then
      raise exception 'SKU, barcode, or QR code already exists in this shop';
    end if;
  end loop;

  return new;
end;
$$;

create or replace function app.assert_unique_variant_scan_codes()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  candidate text;
begin
  foreach candidate in array array[
    nullif(lower(btrim(new.sku)), ''),
    nullif(lower(btrim(coalesce(new.barcode, ''))), '')
  ]
  loop
    continue when candidate is null;

    if exists (
      select 1
      from public.products product_row
      where product_row.store_id = new.store_id
        and candidate = any(array[
          lower(btrim(product_row.sku)),
          nullif(lower(btrim(coalesce(product_row.barcode, ''))), ''),
          nullif(lower(btrim(coalesce(product_row.qr_code, ''))), '')
        ])
    ) or exists (
      select 1
      from public.product_variants variant_row
      where variant_row.store_id = new.store_id
        and variant_row.id is distinct from new.id
        and candidate = any(array[
          lower(btrim(variant_row.sku)),
          nullif(lower(btrim(coalesce(variant_row.barcode, ''))), '')
        ])
    ) then
      raise exception 'SKU or barcode already exists in this shop';
    end if;
  end loop;

  return new;
end;
$$;

drop trigger if exists ensure_unique_product_scan_codes on public.products;
create trigger ensure_unique_product_scan_codes
before insert or update of sku, barcode, qr_code on public.products
for each row
execute function app.assert_unique_product_scan_codes();

drop trigger if exists ensure_unique_variant_scan_codes on public.product_variants;
create trigger ensure_unique_variant_scan_codes
before insert or update of sku, barcode on public.product_variants
for each row
execute function app.assert_unique_variant_scan_codes();

revoke all on function app.cashier_terminal_identity(uuid, text) from public;
revoke all on function app.assert_unique_product_scan_codes() from public;
revoke all on function app.assert_unique_variant_scan_codes() from public;
revoke all on function public.record_offline_transaction(jsonb, text) from public;
grant execute on function public.record_offline_transaction(jsonb, text) to anon, authenticated;
