-- Terminal device secrets stay browser-local. Owners still need a server-side
-- inventory to review and revoke a lost or replaced POS device safely.

create or replace function public.register_cashier_terminal_device(
  target_store_id uuid,
  terminal_label text default 'POS terminal'
)
returns table (device_token text)
language plpgsql
security definer
set search_path = public
as $$
declare
  raw_token text;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can register a cashier terminal';
  end if;

  raw_token := encode(extensions.gen_random_bytes(32), 'hex');
  insert into public.cashier_terminal_devices (store_id, label, token_hash)
  values (
    target_store_id,
    left(coalesce(nullif(btrim(terminal_label), ''), 'POS terminal'), 120),
    encode(extensions.digest(raw_token, 'sha256'), 'hex')
  );

  return query select raw_token;
end;
$$;

create or replace function public.list_cashier_terminal_devices(target_store_id uuid)
returns table (
  id uuid,
  store_id uuid,
  label text,
  is_active boolean,
  created_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Terminal management access denied';
  end if;

  return query
  select
    device.id,
    device.store_id,
    device.label,
    device.is_active,
    device.created_at,
    device.last_used_at,
    device.revoked_at
  from public.cashier_terminal_devices device
  where device.store_id = target_store_id
  order by device.is_active desc, coalesce(device.last_used_at, device.created_at) desc, device.id;
end;
$$;

create or replace function public.revoke_cashier_terminal_device(
  target_store_id uuid,
  target_device_id uuid
)
returns table (
  id uuid,
  store_id uuid,
  label text,
  is_active boolean,
  created_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  revoked_device public.cashier_terminal_devices%rowtype;
begin
  if target_store_id is null or target_device_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Terminal management access denied';
  end if;

  if exists (
    select 1
    from public.cash_shifts shift
    where shift.store_id = target_store_id
      and shift.device_id = target_device_id
      and shift.status = 'open'
  ) then
    raise exception 'Close the open cash shift on this terminal before revoking it';
  end if;

  update public.cashier_terminal_devices device
  set
    is_active = false,
    revoked_at = now()
  where device.id = target_device_id
    and device.store_id = target_store_id
    and device.is_active = true
    and device.revoked_at is null
  returning * into revoked_device;

  if revoked_device.id is null then
    raise exception 'Terminal was not found or has already been revoked';
  end if;

  update public.cashier_terminal_sessions session
  set revoked_at = now()
  where session.device_id = revoked_device.id
    and session.revoked_at is null;

  return query select
    revoked_device.id,
    revoked_device.store_id,
    revoked_device.label,
    revoked_device.is_active,
    revoked_device.created_at,
    revoked_device.last_used_at,
    revoked_device.revoked_at;
end;
$$;

revoke all on function public.register_cashier_terminal_device(uuid, text) from public;
revoke all on function public.list_cashier_terminal_devices(uuid) from public;
revoke all on function public.revoke_cashier_terminal_device(uuid, uuid) from public;
grant execute on function public.register_cashier_terminal_device(uuid, text) to authenticated;
grant execute on function public.list_cashier_terminal_devices(uuid) to authenticated;
grant execute on function public.revoke_cashier_terminal_device(uuid, uuid) to authenticated;

-- The first cash-shift version used unqualified `id` and `note` identifiers
-- inside functions that also return those names. PostgreSQL treats those as
-- ambiguous PL/pgSQL variables. Replacing both functions here keeps a shift
-- usable in production and preserves the existing public RPC signatures.
create or replace function public.open_cash_shift(
  target_store_id uuid,
  terminal_token text,
  opening_float_value numeric default 0,
  opening_note text default null
)
returns table (
  id uuid,
  store_id uuid,
  member_id uuid,
  cashier_name text,
  opened_at timestamptz,
  opening_float numeric,
  expected_cash numeric,
  note text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  active_session public.cashier_terminal_sessions%rowtype;
  created_shift public.cash_shifts%rowtype;
  member_name text;
begin
  if coalesce(opening_float_value, 0) < 0 then
    raise exception 'Opening float cannot be negative';
  end if;

  select session.*
  into active_session
  from public.cashier_terminal_sessions session
  where session.store_id = target_store_id
    and session.token_hash = encode(extensions.digest(coalesce(terminal_token, ''), 'sha256'), 'hex')
    and session.expires_at > now()
    and session.revoked_at is null
  limit 1
  for update;

  if active_session.id is null or active_session.member_id is null
    or not app.can_use_cashier_terminal(target_store_id, terminal_token) then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;

  if exists (
    select 1
    from public.cash_shifts shift
    where shift.store_id = target_store_id
      and shift.device_id = active_session.device_id
      and shift.status = 'open'
  ) then
    raise exception 'This terminal already has an open cash shift';
  end if;

  insert into public.cash_shifts (store_id, device_id, member_id, opening_float, note)
  values (
    target_store_id,
    active_session.device_id,
    active_session.member_id,
    round(coalesce(opening_float_value, 0), 2),
    nullif(btrim(coalesce(opening_note, '')), '')
  )
  returning * into created_shift;

  select member.name
  into member_name
  from public.store_members member
  where member.id = created_shift.member_id;

  return query select
    created_shift.id,
    created_shift.store_id,
    created_shift.member_id,
    member_name,
    created_shift.opened_at,
    created_shift.opening_float,
    created_shift.opening_float,
    created_shift.note;
end;
$$;

create or replace function public.close_cash_shift(
  target_store_id uuid,
  target_shift_id uuid,
  terminal_token text,
  counted_cash_value numeric,
  close_note text default null
)
returns table (
  id uuid,
  store_id uuid,
  member_id uuid,
  cashier_name text,
  opened_at timestamptz,
  opening_float numeric,
  expected_cash numeric,
  counted_cash numeric,
  variance numeric,
  note text,
  closed_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  active_session public.cashier_terminal_sessions%rowtype;
  closing_shift public.cash_shifts%rowtype;
  expected_value numeric;
  member_name text;
begin
  if counted_cash_value is null or counted_cash_value < 0 then
    raise exception 'Counted cash must be zero or greater';
  end if;

  select session.*
  into active_session
  from public.cashier_terminal_sessions session
  where session.store_id = target_store_id
    and session.token_hash = encode(extensions.digest(coalesce(terminal_token, ''), 'sha256'), 'hex')
    and session.expires_at > now()
    and session.revoked_at is null
  limit 1;

  if active_session.id is null or active_session.member_id is null
    or not app.can_use_cashier_terminal(target_store_id, terminal_token) then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;

  select shift.*
  into closing_shift
  from public.cash_shifts shift
  where shift.id = target_shift_id
    and shift.store_id = target_store_id
    and shift.device_id = active_session.device_id
    and shift.member_id = active_session.member_id
    and shift.status = 'open'
  limit 1
  for update;

  if closing_shift.id is null then
    raise exception 'Open cash shift was not found for this cashier';
  end if;

  expected_value := round(coalesce(app.cash_shift_expected_cash(closing_shift.id), closing_shift.opening_float), 2);

  update public.cash_shifts shift
  set
    expected_cash = expected_value,
    counted_cash = round(counted_cash_value, 2),
    variance = round(counted_cash_value, 2) - expected_value,
    note = coalesce(nullif(btrim(coalesce(close_note, '')), ''), shift.note),
    status = 'closed',
    closed_at = now()
  where shift.id = closing_shift.id
  returning * into closing_shift;

  select member.name
  into member_name
  from public.store_members member
  where member.id = closing_shift.member_id;

  return query select
    closing_shift.id,
    closing_shift.store_id,
    closing_shift.member_id,
    member_name,
    closing_shift.opened_at,
    closing_shift.opening_float,
    closing_shift.expected_cash,
    closing_shift.counted_cash,
    closing_shift.variance,
    closing_shift.note,
    closing_shift.closed_at;
end;
$$;
