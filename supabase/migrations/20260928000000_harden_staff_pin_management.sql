-- Staff PINs identify a real person at the till. Keep PIN assignment
-- unambiguous and reserve staff administration for the shop owner or platform.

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
        and member.role = 'owner'
    );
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
  normalized_pin text := nullif(btrim(coalesce(profile_pin, '')), '');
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

  if normalized_pin is not null and length(normalized_pin) < 4 then
    raise exception 'Cashier PIN must have at least four characters';
  end if;

  if profile_id is null and normalized_pin is null then
    raise exception 'A PIN is required for a new cashier profile';
  end if;

  -- bcrypt hashes are salted, so a uniqueness index cannot catch duplicate
  -- PINs. Compare the supplied PIN against the other store profiles first.
  if normalized_pin is not null and exists (
    select 1
    from public.store_members existing_member
    where existing_member.store_id = target_store_id
      and existing_member.id is distinct from profile_id
      and existing_member.role in ('cashier', 'manager')
      and existing_member.pin_code_hash is not null
      and extensions.crypt(normalized_pin, existing_member.pin_code_hash) = existing_member.pin_code_hash
  ) then
    raise exception 'This PIN is already assigned to another staff profile in this shop';
  end if;

  if profile_id is null then
    insert into public.store_members (store_id, user_id, name, role, pin_code_hash, is_active)
    values (
      target_store_id,
      null,
      normalized_name,
      normalized_role,
      extensions.crypt(normalized_pin, extensions.gen_salt('bf', 10)),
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
        when normalized_pin is null then pin_code_hash
        else extensions.crypt(normalized_pin, extensions.gen_salt('bf', 10))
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

create or replace function public.verify_cashier_pin(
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
  matching_member_count integer;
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

  select count(*)
  into matching_member_count
  from public.store_members member
  join public.platform_clients client on client.store_id = member.store_id
  where member.store_id = target_store_id
    and member.role in ('cashier', 'manager')
    and member.is_active = true
    and member.pin_code_hash is not null
    and client.is_active = true
    and (client.trial_ends_at is null or client.trial_ends_at >= now())
    and extensions.crypt(supplied_pin, member.pin_code_hash) = member.pin_code_hash;

  if matching_member_count > 1 then
    raise exception 'This PIN is assigned to more than one active staff profile. Ask the owner to change one PIN';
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
  order by member.created_at, member.id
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

revoke all on function public.save_cashier_profile(uuid, uuid, text, text, text, boolean) from public;
revoke all on function public.verify_cashier_pin(uuid, text, text) from public;
grant execute on function public.save_cashier_profile(uuid, uuid, text, text, text, boolean) to authenticated;
grant execute on function public.verify_cashier_pin(uuid, text, text) to anon, authenticated;
