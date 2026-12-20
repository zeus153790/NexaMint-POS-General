-- Rollback for 20261220110000_trust_visibility_audit_observability.sql
--
-- Restores verify_cashier_pin / save_cashier_profile to their verbatim
-- 20261003 bodies (duplicate PINs become possible again — only roll back
-- if S2 itself is the problem) and removes the audit/error tables,
-- triggers, and RPCs. Audit/error history in the dropped tables is lost;
-- export first if it matters. The frontend keeps working either way: the
-- error beacon and Activity panel feature-detect the missing RPCs.

drop trigger if exists audit_product_price_cost on public.products;
drop trigger if exists audit_store_member_change on public.store_members;
drop trigger if exists audit_store_member_branch_change on public.store_member_branches;
drop trigger if exists audit_terminal_device_change on public.cashier_terminal_devices;
drop function if exists app.audit_product_price_cost();
drop function if exists app.audit_store_member_change();
drop function if exists app.audit_store_member_branch_change();
drop function if exists app.audit_terminal_device_change();
drop function if exists app.log_pos_audit(uuid, uuid, text, text, uuid, text, jsonb, jsonb);

drop function if exists public.report_client_error(uuid, text, text, text, text, text, text);
drop function if exists public.list_client_error_reports(uuid, integer);
drop function if exists public.list_pos_audit_log(uuid, text, integer);
drop function if exists public.list_pos_returns(uuid, integer);
drop table if exists public.client_error_reports;
drop table if exists public.pos_audit_log;

create or replace function public.verify_cashier_pin(
  target_store_id uuid,
  supplied_pin text,
  terminal_device_token text
)
returns table (
  valid boolean,
  session_token text,
  expires_at timestamptz,
  cashier_id uuid,
  cashier_name text,
  cashier_role text,
  branch_id uuid,
  branch_name text,
  device_id uuid,
  terminal_label text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  matching_device public.cashier_terminal_devices%rowtype;
  matching_member public.store_members%rowtype;
  matched_branch_name text;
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

  select device_row.*
  into matching_device
  from public.cashier_terminal_devices device_row
  join public.branches branch_row
    on branch_row.id = device_row.branch_id
    and branch_row.store_id = device_row.store_id
    and branch_row.is_active = true
  where device_row.store_id = target_store_id
    and device_row.token_hash = encode(extensions.digest(terminal_device_token, 'sha256'), 'hex')
    and device_row.is_active = true
    and device_row.revoked_at is null
  limit 1
  for update;

  if matching_device.id is null then
    raise exception 'Terminal device is not registered for an active branch of this shop';
  end if;

  if matching_device.pin_locked_until is not null and matching_device.pin_locked_until > now() then
    raise exception 'Cashier PIN is temporarily locked. Try again in a few minutes';
  end if;

  select member_row.*
  into matching_member
  from public.store_members member_row
  join public.store_member_branches branch_access
    on branch_access.member_id = member_row.id
    and branch_access.branch_id = matching_device.branch_id
  join public.platform_clients client_row
    on client_row.store_id = member_row.store_id
  where member_row.store_id = target_store_id
    and member_row.role in ('cashier', 'manager')
    and member_row.is_active = true
    and member_row.pin_code_hash is not null
    and client_row.is_active = true
    and (client_row.trial_ends_at is null or client_row.trial_ends_at >= now())
    and extensions.crypt(supplied_pin, member_row.pin_code_hash) = member_row.pin_code_hash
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

  update public.cashier_terminal_sessions session_row
  set revoked_at = now()
  where session_row.device_id = matching_device.id
    and session_row.revoked_at is null;

  raw_token := encode(extensions.gen_random_bytes(32), 'hex');
  session_expiry := now() + interval '12 hours';
  insert into public.cashier_terminal_sessions (
    store_id,
    device_id,
    member_id,
    branch_id,
    token_hash,
    expires_at,
    last_used_at
  )
  values (
    target_store_id,
    matching_device.id,
    matching_member.id,
    matching_device.branch_id,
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

  select branch_row.name
  into matched_branch_name
  from public.branches branch_row
  where branch_row.id = matching_device.branch_id;

  return query
  select
    true,
    raw_token,
    session_expiry,
    matching_member.id,
    matching_member.name,
    matching_member.role,
    matching_device.branch_id,
    matched_branch_name,
    matching_device.id,
    matching_device.label;
end;
$$;

create or replace function public.save_cashier_profile(
  target_store_id uuid,
  profile_id uuid,
  profile_name text,
  profile_role text,
  profile_pin text,
  profile_is_active boolean,
  profile_branch_ids uuid[]
)
returns table (
  id uuid,
  store_id uuid,
  name text,
  role text,
  is_active boolean,
  branch_ids uuid[],
  branch_names text[],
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
  normalized_branch_ids uuid[] := coalesce(
    array(
      select distinct supplied_branch_id
      from unnest(coalesce(profile_branch_ids, array[]::uuid[])) supplied_branch_id
      order by supplied_branch_id
    ),
    array[]::uuid[]
  );
  saved_member public.store_members%rowtype;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Staff management access denied';
  end if;

  if normalized_name is null then
    raise exception 'Staff name is required';
  end if;

  if normalized_role not in ('cashier', 'manager') then
    raise exception 'Staff role must be cashier or manager';
  end if;

  if cardinality(normalized_branch_ids) = 0 then
    raise exception 'Assign this staff PIN to at least one active branch';
  end if;

  if exists (
    select 1
    from unnest(normalized_branch_ids) supplied_branch_id
    where not exists (
      select 1
      from public.branches branch_row
      where branch_row.id = supplied_branch_id
        and branch_row.store_id = target_store_id
        and branch_row.is_active = true
    )
  ) then
    raise exception 'Every assigned branch must be active and belong to this shop';
  end if;

  if profile_pin is not null and btrim(profile_pin) <> '' and length(btrim(profile_pin)) < 4 then
    raise exception 'Staff PIN must have at least four characters';
  end if;

  perform pg_advisory_xact_lock(hashtext(target_store_id::text));

  if profile_id is null then
    if profile_pin is null or btrim(profile_pin) = '' then
      raise exception 'A PIN is required for a new staff profile';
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
    returning * into saved_member;
  else
    update public.store_members member_row
    set
      name = normalized_name,
      role = normalized_role,
      is_active = coalesce(profile_is_active, true),
      pin_code_hash = case
        when profile_pin is null or btrim(profile_pin) = '' then member_row.pin_code_hash
        else extensions.crypt(btrim(profile_pin), extensions.gen_salt('bf', 10))
      end
    where member_row.id = profile_id
      and member_row.store_id = target_store_id
      and member_row.role in ('cashier', 'manager')
    returning * into saved_member;

    if saved_member.id is null then
      raise exception 'Staff profile was not found';
    end if;
  end if;

  delete from public.store_member_branches branch_access
  where branch_access.member_id = saved_member.id;

  insert into public.store_member_branches (store_id, branch_id, member_id)
  select target_store_id, supplied_branch_id, saved_member.id
  from unnest(normalized_branch_ids) supplied_branch_id;

  -- A PIN, role, or branch assignment change is effective immediately.
  update public.cashier_terminal_sessions session_row
  set revoked_at = now()
  where session_row.member_id = saved_member.id
    and session_row.revoked_at is null;

  return query
  select
    saved_member.id,
    saved_member.store_id,
    saved_member.name,
    saved_member.role,
    saved_member.is_active,
    coalesce(array_agg(branch_row.id order by branch_row.is_default desc, lower(branch_row.name)), array[]::uuid[]),
    coalesce(array_agg(branch_row.name order by branch_row.is_default desc, lower(branch_row.name)), array[]::text[]),
    saved_member.last_used_at,
    saved_member.created_at
  from public.store_member_branches branch_access
  join public.branches branch_row on branch_row.id = branch_access.branch_id
  where branch_access.member_id = saved_member.id
  group by saved_member.id, saved_member.store_id, saved_member.name, saved_member.role, saved_member.is_active, saved_member.last_used_at, saved_member.created_at;
end;
$$;

revoke all on function public.verify_cashier_pin(uuid, text, text) from public;
revoke all on function public.save_cashier_profile(uuid, uuid, text, text, text, boolean, uuid[]) from public;
grant execute on function public.verify_cashier_pin(uuid, text, text) to anon, authenticated;
grant execute on function public.save_cashier_profile(uuid, uuid, text, text, text, boolean, uuid[]) to authenticated;
