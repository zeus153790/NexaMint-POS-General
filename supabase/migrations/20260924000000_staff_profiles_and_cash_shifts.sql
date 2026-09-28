-- Cashier accountability for real retail operations.
-- A platform client PIN used to unlock a generic terminal identity. This migration
-- creates PIN-backed staff profiles, protects their hashes from direct reads, and
-- introduces per-terminal cash shifts with a verifiable close-out variance.

alter table public.store_members
  alter column user_id drop not null;

alter table public.store_members
  add column if not exists last_used_at timestamptz;

alter table public.cashier_terminal_sessions
  add column if not exists member_id uuid references public.store_members(id) on delete set null;

create index if not exists idx_cashier_terminal_sessions_member_active
  on public.cashier_terminal_sessions (store_id, member_id, expires_at)
  where revoked_at is null;

-- Preserve every existing provisioned shop: its legacy cashier PIN becomes the
-- initial named cashier profile. From here, PINs are maintained per staff profile.
insert into public.store_members (store_id, user_id, name, role, pin_code_hash, is_active)
select
  client.store_id,
  null,
  'Cashier 01',
  'cashier',
  client.cashier_pin_hash,
  true
from public.platform_clients client
where client.store_id is not null
  and client.cashier_pin_hash is not null
  and not exists (
    select 1
    from public.store_members member
    where member.store_id = client.store_id
      and member.role in ('cashier', 'manager')
      and member.pin_code_hash is not null
  );

create or replace function app.create_default_cashier_profile()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.store_id is not null and new.cashier_pin_hash is not null then
    insert into public.store_members (store_id, user_id, name, role, pin_code_hash, is_active)
    select new.store_id, null, 'Cashier 01', 'cashier', new.cashier_pin_hash, true
    where not exists (
      select 1
      from public.store_members member
      where member.store_id = new.store_id
        and member.role in ('cashier', 'manager')
        and member.pin_code_hash is not null
    );
  end if;
  return new;
end;
$$;

drop trigger if exists create_default_cashier_profile on public.platform_clients;
create trigger create_default_cashier_profile
after insert on public.platform_clients
for each row
execute function app.create_default_cashier_profile();

create or replace function app.can_manage_store_staff(target_store_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select app.is_platform_admin()
    or exists (
      select 1
      from public.stores store
      where store.id = target_store_id
        and store.owner_user_id = auth.uid()
    )
    or exists (
      select 1
      from public.store_members member
      where member.store_id = target_store_id
        and member.user_id = auth.uid()
        and member.is_active = true
        and member.role in ('owner', 'manager')
    );
$$;

create or replace function app.cashier_session_member(
  target_store_id uuid,
  terminal_token text
)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select session.member_id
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
  limit 1;
$$;

create or replace function app.can_use_cashier_terminal(
  target_store_id uuid,
  terminal_token text
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select app.cashier_session_member(target_store_id, terminal_token) is not null;
$$;

drop function if exists public.verify_cashier_pin(uuid, text, text);

create function public.verify_cashier_pin(
  target_store_id uuid,
  supplied_pin text,
  terminal_device_token text
)
returns table (
  session_token text,
  expires_at timestamptz,
  cashier_id uuid,
  cashier_name text,
  cashier_role text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  matching_device public.cashier_terminal_devices%rowtype;
  matching_member public.store_members%rowtype;
  raw_token text;
  session_expiry timestamptz;
begin
  if target_store_id is null
    or supplied_pin is null
    or btrim(supplied_pin) = ''
    or terminal_device_token is null
    or btrim(terminal_device_token) = '' then
    return;
  end if;

  select device.*
  into matching_device
  from public.cashier_terminal_devices device
  where device.store_id = target_store_id
    and device.token_hash = encode(extensions.digest(terminal_device_token, 'sha256'), 'hex')
    and device.is_active = true
    and device.revoked_at is null
  limit 1
  for update;

  if matching_device.id is null then
    raise exception 'Terminal device is not registered for this shop';
  end if;

  if matching_device.pin_locked_until is not null and matching_device.pin_locked_until > now() then
    raise exception 'Cashier PIN is temporarily locked. Try again in a few minutes';
  end if;

  select member.*
  into matching_member
  from public.store_members member
  join public.platform_clients client on client.store_id = member.store_id
  where member.store_id = target_store_id
    and member.role in ('cashier', 'manager')
    and member.is_active = true
    and member.pin_code_hash is not null
    and client.is_active = true
    and (client.trial_ends_at is null or client.trial_ends_at >= now())
    and extensions.crypt(supplied_pin, member.pin_code_hash) = member.pin_code_hash
  limit 1;

  if matching_member.id is null then
    update public.cashier_terminal_devices
    set
      failed_pin_attempts = failed_pin_attempts + 1,
      pin_locked_until = case
        when failed_pin_attempts + 1 >= 5 then now() + interval '5 minutes'
        else null
      end
    where id = matching_device.id;
    return;
  end if;

  delete from public.cashier_terminal_sessions session
  where session.store_id = target_store_id
    and (session.expires_at <= now() or session.revoked_at is not null);

  raw_token := encode(extensions.gen_random_bytes(32), 'hex');
  session_expiry := now() + interval '12 hours';

  insert into public.cashier_terminal_sessions (
    store_id,
    device_id,
    member_id,
    token_hash,
    expires_at,
    last_used_at
  )
  values (
    target_store_id,
    matching_device.id,
    matching_member.id,
    encode(extensions.digest(raw_token, 'sha256'), 'hex'),
    session_expiry,
    now()
  );

  update public.cashier_terminal_devices
  set
    last_used_at = now(),
    failed_pin_attempts = 0,
    pin_locked_until = null
  where id = matching_device.id;

  update public.store_members
  set last_used_at = now()
  where id = matching_member.id;

  return query select raw_token, session_expiry, matching_member.id, matching_member.name, matching_member.role;
end;
$$;

create or replace function public.list_cashier_profiles(target_store_id uuid)
returns table (
  id uuid,
  store_id uuid,
  name text,
  role text,
  is_active boolean,
  last_used_at timestamptz,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Staff management access denied';
  end if;

  return query
  select member.id, member.store_id, member.name, member.role, member.is_active, member.last_used_at, member.created_at
  from public.store_members member
  where member.store_id = target_store_id
    and member.role in ('cashier', 'manager')
  order by member.is_active desc, member.name asc;
end;
$$;

create or replace function public.save_cashier_profile(
  target_store_id uuid,
  profile_id uuid default null,
  profile_name text default null,
  profile_role text default 'cashier',
  profile_pin text default null,
  profile_is_active boolean default true
)
returns table (
  id uuid,
  store_id uuid,
  name text,
  role text,
  is_active boolean,
  last_used_at timestamptz,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  normalized_name text := nullif(btrim(coalesce(profile_name, '')), '');
  normalized_role text := coalesce(nullif(btrim(profile_role), ''), 'cashier');
  saved_profile public.store_members%rowtype;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Staff management access denied';
  end if;

  if normalized_name is null then
    raise exception 'Cashier name is required';
  end if;

  if normalized_role not in ('cashier', 'manager') then
    raise exception 'Cashier role must be cashier or manager';
  end if;

  if profile_pin is not null and btrim(profile_pin) <> '' and length(btrim(profile_pin)) < 4 then
    raise exception 'Cashier PIN must have at least four characters';
  end if;

  if profile_id is null then
    if profile_pin is null or btrim(profile_pin) = '' then
      raise exception 'A PIN is required for a new cashier profile';
    end if;

    insert into public.store_members (store_id, user_id, name, role, pin_code_hash, is_active)
    values (
      target_store_id,
      null,
      normalized_name,
      normalized_role,
      extensions.crypt(btrim(profile_pin), extensions.gen_salt('bf', 10)),
      coalesce(profile_is_active, true)
    )
    returning * into saved_profile;
  else
    update public.store_members
    set
      name = normalized_name,
      role = normalized_role,
      is_active = coalesce(profile_is_active, true),
      pin_code_hash = case
        when profile_pin is null or btrim(profile_pin) = '' then pin_code_hash
        else extensions.crypt(btrim(profile_pin), extensions.gen_salt('bf', 10))
      end
    where id = profile_id
      and store_id = target_store_id
      and role in ('cashier', 'manager')
    returning * into saved_profile;

    if saved_profile.id is null then
      raise exception 'Cashier profile was not found';
    end if;
  end if;

  return query select
    saved_profile.id,
    saved_profile.store_id,
    saved_profile.name,
    saved_profile.role,
    saved_profile.is_active,
    saved_profile.last_used_at,
    saved_profile.created_at;
end;
$$;

create table if not exists public.cash_shifts (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  device_id uuid not null references public.cashier_terminal_devices(id) on delete restrict,
  member_id uuid not null references public.store_members(id) on delete restrict,
  opening_float numeric(14, 2) not null default 0 check (opening_float >= 0),
  expected_cash numeric(14, 2),
  counted_cash numeric(14, 2) check (counted_cash is null or counted_cash >= 0),
  variance numeric(14, 2),
  note text,
  status text not null default 'open' check (status in ('open', 'closed')),
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index if not exists idx_cash_shifts_one_open_per_terminal
  on public.cash_shifts (store_id, device_id)
  where status = 'open';

create index if not exists idx_cash_shifts_store_member_opened
  on public.cash_shifts (store_id, member_id, opened_at desc);

alter table public.transactions
  add column if not exists cash_shift_id uuid references public.cash_shifts(id) on delete set null;

create index if not exists idx_transactions_cash_shift on public.transactions (cash_shift_id);

create or replace function app.cash_shift_expected_cash(target_shift_id uuid)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select shift.opening_float + coalesce(sum(payment.amount) filter (where payment.method = 'cash'), 0)
  from public.cash_shifts shift
  left join public.transactions transaction_row
    on transaction_row.cash_shift_id = shift.id
    and transaction_row.status = 'completed'
  left join public.payments payment on payment.transaction_id = transaction_row.id
  where shift.id = target_shift_id
  group by shift.id, shift.opening_float;
$$;

create or replace function public.get_active_cash_shift(
  target_store_id uuid,
  terminal_token text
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
begin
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

  return query
  select
    shift.id,
    shift.store_id,
    shift.member_id,
    member.name,
    shift.opened_at,
    shift.opening_float,
    app.cash_shift_expected_cash(shift.id),
    shift.note
  from public.cash_shifts shift
  join public.store_members member on member.id = shift.member_id
  where shift.store_id = target_store_id
    and shift.device_id = active_session.device_id
    and shift.member_id = active_session.member_id
    and shift.status = 'open'
  limit 1;
end;
$$;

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

  select name into member_name from public.store_members where id = created_shift.member_id;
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

  update public.cash_shifts
  set
    expected_cash = expected_value,
    counted_cash = round(counted_cash_value, 2),
    variance = round(counted_cash_value, 2) - expected_value,
    note = coalesce(nullif(btrim(coalesce(close_note, '')), ''), note),
    status = 'closed',
    closed_at = now()
  where id = closing_shift.id
  returning * into closing_shift;

  select name into member_name from public.store_members where id = closing_shift.member_id;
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

-- Re-wrap the trusted base sale write. The base validates prices, stock and
-- payments; this layer attaches a verified shift/staff identity and then keeps
-- proportional discount allocation intact.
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
  inserted_transaction_id uuid;
  target_store_id uuid;
  target_shift_id uuid;
  shift_member_id uuid;
  trusted_member_id uuid;
  trusted_member_name text;
begin
  inserted_transaction_id := public.record_offline_transaction_base(transaction_payload, terminal_token);
  target_store_id := nullif(transaction_payload ->> 'storeId', '')::uuid;

  if target_store_id is not null and terminal_token is not null and btrim(terminal_token) <> '' then
    trusted_member_id := app.cashier_session_member(target_store_id, terminal_token);
  end if;

  if transaction_payload ->> 'cashShiftId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    target_shift_id := (transaction_payload ->> 'cashShiftId')::uuid;
    select shift.member_id, member.name
    into shift_member_id, trusted_member_name
    from public.cash_shifts shift
    join public.store_members member on member.id = shift.member_id
    where shift.id = target_shift_id
      and shift.store_id = target_store_id;

    if shift_member_id is null then
      raise exception 'Cash shift does not belong to this store';
    end if;

    update public.transactions
    set
      cash_shift_id = coalesce(cash_shift_id, target_shift_id),
      member_id = coalesce(member_id, shift_member_id),
      metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
        'cashierName', trusted_member_name,
        'cashierMemberId', shift_member_id,
        'cashShiftId', target_shift_id
      )
    where id = inserted_transaction_id;
  elsif trusted_member_id is not null then
    select name into trusted_member_name from public.store_members where id = trusted_member_id;
    update public.transactions
    set
      member_id = coalesce(member_id, trusted_member_id),
      metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
        'cashierName', trusted_member_name,
        'cashierMemberId', trusted_member_id
      )
    where id = inserted_transaction_id;
  end if;

  perform app.allocate_transaction_discount(inserted_transaction_id);
  return inserted_transaction_id;
end;
$$;

-- PIN hashes are never a normal API response. The staff RPCs above expose only
-- the safe profile columns required by owners and managers.
revoke all on table public.store_members from authenticated;
revoke select on table public.platform_clients from authenticated;
grant select (
  id,
  auth_user_id,
  store_id,
  business_name,
  owner_name,
  owner_email,
  plan,
  preset_id,
  modules,
  monthly_price,
  setup_fee,
  trial_ends_at,
  is_active,
  notes,
  created_at,
  updated_at
) on public.platform_clients to authenticated;

alter table public.cash_shifts enable row level security;
revoke all on table public.cash_shifts from anon, authenticated;

revoke execute on function app.create_default_cashier_profile() from public;
revoke execute on function app.can_manage_store_staff(uuid) from public;
revoke execute on function app.cashier_session_member(uuid, text) from public;
revoke execute on function app.cash_shift_expected_cash(uuid) from public;
revoke execute on function public.verify_cashier_pin(uuid, text, text) from public;
revoke execute on function public.list_cashier_profiles(uuid) from public;
revoke execute on function public.save_cashier_profile(uuid, uuid, text, text, text, boolean) from public;
revoke execute on function public.get_active_cash_shift(uuid, text) from public;
revoke execute on function public.open_cash_shift(uuid, text, numeric, text) from public;
revoke execute on function public.close_cash_shift(uuid, uuid, text, numeric, text) from public;
revoke execute on function public.record_offline_transaction(jsonb, text) from public;

grant execute on function public.verify_cashier_pin(uuid, text, text) to anon, authenticated;
grant execute on function public.get_active_cash_shift(uuid, text) to anon, authenticated;
grant execute on function public.open_cash_shift(uuid, text, numeric, text) to anon, authenticated;
grant execute on function public.close_cash_shift(uuid, uuid, text, numeric, text) to anon, authenticated;
grant execute on function public.record_offline_transaction(jsonb, text) to anon, authenticated;
grant execute on function public.list_cashier_profiles(uuid) to authenticated;
grant execute on function public.save_cashier_profile(uuid, uuid, text, text, text, boolean) to authenticated;
