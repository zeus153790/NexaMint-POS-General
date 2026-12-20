-- Batch S2: trust & visibility (Silent Essentials Audit 2026-12-20, §6/§7).
--
-- 1. Duplicate-PIN rejection restored. The 20261003 rewrite of
--    save_cashier_profile dropped the duplicate-PIN check and
--    verify_cashier_pin took `limit 1` with no ORDER BY, so two active
--    staff sharing a PIN attributed sales/returns to an arbitrary one.
--    save_cashier_profile now bcrypt-compares a supplied PIN against every
--    other ACTIVE cashier/manager in the same store and rejects a match
--    (stable 'DUPLICATE_STAFF_PIN' marker for the frontend to translate).
--    verify_cashier_pin now detects an ambiguous match (pre-existing
--    duplicates), counts it as a failed attempt toward the device lockout,
--    writes an audit row, and returns no session instead of guessing.
--    It deliberately returns empty rather than raising: raising would roll
--    back the lockout counter and the audit row with the transaction.
--
-- 2. Audit trail: new public.pos_audit_log (financial_audit_log stays the
--    expense-module ledger; this is the POS trust ledger and is NOT gated
--    behind the expense_management module). Logging is trigger-based so
--    every write path is covered without rewriting the wrapper chains:
--    product price/cost changes, staff create/PIN/role/active changes,
--    staff branch assignment, terminal register/revoke. PIN hashes are
--    never written to the log. Owner read via list_pos_audit_log;
--    returns get their first owner list via list_pos_returns.
--
-- 3. Observability: public.client_error_reports + report_client_error RPC
--    (anon/terminal-safe, size-capped, rate-limited, server-side dedupe by
--    fingerprint). No PII/secrets columns exist; the client sanitizes and
--    truncates before sending. Owner/platform-admin read only.
--
-- Signatures of verify_cashier_pin / save_cashier_profile are unchanged,
-- so old and new frontends both work before/after. New RPCs are additive;
-- the frontend feature-detects their absence. Drift guards accept either
-- the pre-S2 or post-S2 body so re-running is a no-op redefinition.

do $$
declare
  function_body text;
begin
  if to_regprocedure('public.verify_cashier_pin(uuid,text,text)') is null then
    raise exception 'S2 aborted: verify_cashier_pin is missing. Apply the earlier migrations first.';
  end if;
  select pg_get_functiondef('public.verify_cashier_pin(uuid,text,text)'::regprocedure)
    into function_body;
  if function_body not like '%Cashier PIN is temporarily locked%'
    or (function_body not like '%limit 1;%' and function_body not like '%ambiguous_pin_login%') then
    raise exception 'S2 aborted: live verify_cashier_pin body does not match the repository definition (drift). Reconcile by hand instead of overwriting.';
  end if;

  if to_regprocedure('public.save_cashier_profile(uuid,uuid,text,text,text,boolean,uuid[])') is null then
    raise exception 'S2 aborted: save_cashier_profile is missing. Apply the earlier migrations first.';
  end if;
  select pg_get_functiondef('public.save_cashier_profile(uuid,uuid,text,text,text,boolean,uuid[])'::regprocedure)
    into function_body;
  if function_body not like '%Assign this staff PIN to at least one active branch%'
    or (function_body not like '%delete from public.store_member_branches%'
        and function_body not like '%DUPLICATE_STAFF_PIN%') then
    raise exception 'S2 aborted: live save_cashier_profile body does not match the repository definition (drift). Reconcile by hand instead of overwriting.';
  end if;

  if to_regclass('public.financial_audit_log') is null
    or to_regclass('public.transaction_returns') is null
    or to_regclass('public.products') is null then
    raise exception 'S2 aborted: expected tables are missing. Apply the earlier migrations first.';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Audit log table + writer helper
-- ---------------------------------------------------------------------------

create table if not exists public.pos_audit_log (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid references public.branches(id) on delete set null,
  actor_user_id uuid references auth.users(id) on delete set null,
  action text not null,
  entity_type text not null,
  entity_id uuid not null,
  entity_label text,
  before_data jsonb,
  after_data jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_pos_audit_store_created
  on public.pos_audit_log (store_id, created_at desc);
create index if not exists idx_pos_audit_store_action_created
  on public.pos_audit_log (store_id, action, created_at desc);

alter table public.pos_audit_log enable row level security;
revoke all on table public.pos_audit_log from public, anon, authenticated;

create or replace function app.log_pos_audit(
  target_store_id uuid,
  target_branch_id uuid,
  audit_action text,
  audit_entity_type text,
  audit_entity_id uuid,
  audit_entity_label text,
  audit_before jsonb,
  audit_after jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or audit_entity_id is null then
    return;
  end if;
  insert into public.pos_audit_log (
    store_id, branch_id, actor_user_id, action, entity_type, entity_id,
    entity_label, before_data, after_data
  )
  values (
    target_store_id, target_branch_id, auth.uid(), audit_action,
    audit_entity_type, audit_entity_id, left(audit_entity_label, 200),
    audit_before, audit_after
  );
end;
$$;

revoke all on function app.log_pos_audit(uuid, uuid, text, text, uuid, text, jsonb, jsonb)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Audit triggers (cover every write path; no wrapper-chain rewrites)
-- ---------------------------------------------------------------------------

create or replace function app.audit_product_price_cost()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.price is distinct from old.price then
    perform app.log_pos_audit(
      new.store_id, null, 'price_changed', 'product', new.id, new.name,
      jsonb_build_object('price', old.price),
      jsonb_build_object('price', new.price)
    );
  end if;
  if new.cost is distinct from old.cost then
    perform app.log_pos_audit(
      new.store_id, null, 'cost_changed', 'product', new.id, new.name,
      jsonb_build_object('cost', old.cost),
      jsonb_build_object('cost', new.cost)
    );
  end if;
  return new;
end;
$$;

drop trigger if exists audit_product_price_cost on public.products;
create trigger audit_product_price_cost
  after update of price, cost on public.products
  for each row execute function app.audit_product_price_cost();

create or replace function app.audit_store_member_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if new.role in ('cashier', 'manager') then
      perform app.log_pos_audit(
        new.store_id, null, 'staff_created', 'staff', new.id, new.name,
        null,
        jsonb_build_object('role', new.role, 'is_active', new.is_active,
                           'pin_set', new.pin_code_hash is not null)
      );
    end if;
    return new;
  end if;

  -- PIN hash values are never logged, only the fact of the change.
  if new.pin_code_hash is distinct from old.pin_code_hash
    and new.role in ('cashier', 'manager') then
    perform app.log_pos_audit(
      new.store_id, null, 'staff_pin_changed', 'staff', new.id, new.name,
      null, jsonb_build_object('pin_set', new.pin_code_hash is not null)
    );
  end if;
  if new.role is distinct from old.role then
    perform app.log_pos_audit(
      new.store_id, null, 'staff_role_changed', 'staff', new.id, new.name,
      jsonb_build_object('role', old.role),
      jsonb_build_object('role', new.role)
    );
  end if;
  if new.is_active is distinct from old.is_active then
    perform app.log_pos_audit(
      new.store_id, null,
      case when new.is_active then 'staff_activated' else 'staff_deactivated' end,
      'staff', new.id, new.name,
      jsonb_build_object('is_active', old.is_active),
      jsonb_build_object('is_active', new.is_active)
    );
  end if;
  return new;
end;
$$;

drop trigger if exists audit_store_member_change on public.store_members;
create trigger audit_store_member_change
  after insert or update on public.store_members
  for each row execute function app.audit_store_member_change();

create or replace function app.audit_store_member_branch_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  member_name text;
  branch_name text;
begin
  if tg_op = 'INSERT' then
    select member_row.name into member_name
    from public.store_members member_row where member_row.id = new.member_id;
    select branch_row.name into branch_name
    from public.branches branch_row where branch_row.id = new.branch_id;
    perform app.log_pos_audit(
      new.store_id, new.branch_id, 'staff_branch_assigned', 'staff',
      new.member_id, member_name, null,
      jsonb_build_object('branch_id', new.branch_id, 'branch_name', branch_name)
    );
    return new;
  end if;

  select member_row.name into member_name
  from public.store_members member_row where member_row.id = old.member_id;
  select branch_row.name into branch_name
  from public.branches branch_row where branch_row.id = old.branch_id;
  perform app.log_pos_audit(
    old.store_id, old.branch_id, 'staff_branch_removed', 'staff',
    old.member_id, member_name,
    jsonb_build_object('branch_id', old.branch_id, 'branch_name', branch_name),
    null
  );
  return old;
end;
$$;

drop trigger if exists audit_store_member_branch_change on public.store_member_branches;
create trigger audit_store_member_branch_change
  after insert or delete on public.store_member_branches
  for each row execute function app.audit_store_member_branch_change();

create or replace function app.audit_terminal_device_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    perform app.log_pos_audit(
      new.store_id, new.branch_id, 'terminal_registered', 'terminal',
      new.id, new.label, null,
      jsonb_build_object('branch_id', new.branch_id, 'is_active', new.is_active)
    );
    return new;
  end if;

  if (new.is_active is distinct from old.is_active and new.is_active = false)
    or (new.revoked_at is distinct from old.revoked_at and new.revoked_at is not null) then
    perform app.log_pos_audit(
      new.store_id, new.branch_id, 'terminal_revoked', 'terminal',
      new.id, new.label,
      jsonb_build_object('is_active', old.is_active),
      jsonb_build_object('is_active', new.is_active, 'revoked_at', new.revoked_at)
    );
  end if;
  return new;
end;
$$;

drop trigger if exists audit_terminal_device_change on public.cashier_terminal_devices;
create trigger audit_terminal_device_change
  after insert or update on public.cashier_terminal_devices
  for each row execute function app.audit_terminal_device_change();

revoke all on function app.audit_product_price_cost() from public, anon, authenticated;
revoke all on function app.audit_store_member_change() from public, anon, authenticated;
revoke all on function app.audit_store_member_branch_change() from public, anon, authenticated;
revoke all on function app.audit_terminal_device_change() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Client error reports (free-tier observability beacon)
-- ---------------------------------------------------------------------------

create table if not exists public.client_error_reports (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid references public.stores(id) on delete set null,
  fingerprint text not null,
  source text not null,
  message text not null,
  stack text,
  page_path text,
  user_agent text,
  occurrence_count integer not null default 1,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create index if not exists idx_client_errors_store_last_seen
  on public.client_error_reports (store_id, last_seen_at desc);
create index if not exists idx_client_errors_fingerprint_last_seen
  on public.client_error_reports (fingerprint, last_seen_at desc);

alter table public.client_error_reports enable row level security;
revoke all on table public.client_error_reports from public, anon, authenticated;

-- Insert-only beacon. Callable by anon (pre-login / locked terminal) and
-- authenticated (owner) sessions alike; the terminal JWT also lands in the
-- authenticated role. Hard size caps, a per-fingerprint + global rate
-- limit, and 5-minute dedupe (occurrence_count) keep a crash loop or a
-- hostile client from flooding the free-tier database. Returns false when
-- rate-limited/dropped; the client is fail-silent either way. An unknown
-- store id is stored as null rather than erroring.
create or replace function public.report_client_error(
  target_store_id uuid,
  error_source text,
  error_message text,
  error_stack text,
  error_page_path text,
  error_user_agent text,
  error_fingerprint text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_store_id uuid;
  clean_fingerprint text := left(coalesce(nullif(btrim(error_fingerprint), ''), 'unknown'), 64);
  existing_id uuid;
begin
  if error_message is null or btrim(error_message) = '' then
    return false;
  end if;

  select store_row.id into resolved_store_id
  from public.stores store_row where store_row.id = target_store_id;

  -- Global flood guard: at most ~120 fresh rows per minute platform-wide.
  if (select count(*) from public.client_error_reports report_row
      where report_row.first_seen_at > now() - interval '1 minute') >= 120 then
    return false;
  end if;

  select report_row.id into existing_id
  from public.client_error_reports report_row
  where report_row.fingerprint = clean_fingerprint
    and report_row.store_id is not distinct from resolved_store_id
    and report_row.last_seen_at > now() - interval '5 minutes'
  order by report_row.last_seen_at desc
  limit 1;

  if existing_id is not null then
    update public.client_error_reports report_row
    set occurrence_count = report_row.occurrence_count + 1,
        last_seen_at = now()
    where report_row.id = existing_id;
    return true;
  end if;

  -- Per-fingerprint guard for distinct rows (dedupe above absorbs repeats).
  if (select count(*) from public.client_error_reports report_row
      where report_row.fingerprint = clean_fingerprint
        and report_row.first_seen_at > now() - interval '10 minutes') >= 20 then
    return false;
  end if;

  insert into public.client_error_reports (
    store_id, fingerprint, source, message, stack, page_path, user_agent
  )
  values (
    resolved_store_id,
    clean_fingerprint,
    left(coalesce(nullif(btrim(error_source), ''), 'window'), 40),
    left(btrim(error_message), 500),
    left(error_stack, 4000),
    left(error_page_path, 300),
    left(error_user_agent, 300)
  );
  return true;
end;
$$;

create or replace function public.list_client_error_reports(
  target_store_id uuid,
  result_limit integer default 100
)
returns table (
  id uuid,
  store_id uuid,
  fingerprint text,
  source text,
  message text,
  stack text,
  page_path text,
  user_agent text,
  occurrence_count integer,
  first_seen_at timestamptz,
  last_seen_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null then
    if not app.is_platform_admin() then
      raise exception 'Client error access denied';
    end if;
  elsif not app.can_manage_store_staff(target_store_id) then
    raise exception 'Client error access denied';
  end if;

  return query
  select report_row.id, report_row.store_id, report_row.fingerprint,
    report_row.source, report_row.message, report_row.stack,
    report_row.page_path, report_row.user_agent, report_row.occurrence_count,
    report_row.first_seen_at, report_row.last_seen_at
  from public.client_error_reports report_row
  where (target_store_id is null and report_row.store_id is null)
     or report_row.store_id = target_store_id
  order by report_row.last_seen_at desc
  limit greatest(1, least(coalesce(result_limit, 100), 500));
end;
$$;

-- ---------------------------------------------------------------------------
-- Owner Activity reads: audit log (filterable) + returns list
-- ---------------------------------------------------------------------------

create or replace function public.list_pos_audit_log(
  target_store_id uuid,
  action_filter text default null,
  result_limit integer default 100
)
returns table (
  id uuid,
  branch_id uuid,
  actor_user_id uuid,
  action text,
  entity_type text,
  entity_id uuid,
  entity_label text,
  before_data jsonb,
  after_data jsonb,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  normalized_filter text := nullif(lower(btrim(coalesce(action_filter, ''))), '');
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Activity access denied';
  end if;

  return query
  select audit_row.id, audit_row.branch_id, audit_row.actor_user_id,
    audit_row.action, audit_row.entity_type, audit_row.entity_id,
    audit_row.entity_label, audit_row.before_data, audit_row.after_data,
    audit_row.created_at
  from public.pos_audit_log audit_row
  where audit_row.store_id = target_store_id
    and (
      normalized_filter is null
      or normalized_filter = 'all'
      or (normalized_filter = 'price' and audit_row.action in ('price_changed', 'cost_changed'))
      or (normalized_filter = 'staff' and (audit_row.action like 'staff\_%' or audit_row.action = 'ambiguous_pin_login'))
      or (normalized_filter = 'terminal' and audit_row.action like 'terminal\_%')
      or audit_row.action = normalized_filter
    )
  order by audit_row.created_at desc
  limit greatest(1, least(coalesce(result_limit, 100), 500));
end;
$$;

create or replace function public.list_pos_returns(
  target_store_id uuid,
  result_limit integer default 100
)
returns table (
  id uuid,
  original_transaction_id uuid,
  original_receipt_number text,
  return_receipt_number text,
  member_id uuid,
  member_name text,
  reason text,
  refund_method text,
  refund_total numeric,
  item_count bigint,
  returned_quantity numeric,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Returns access denied';
  end if;

  return query
  select return_row.id,
    return_row.original_transaction_id,
    original_tx.transaction_number,
    return_tx.transaction_number,
    return_row.member_id,
    member_row.name,
    return_row.reason,
    return_row.refund_method,
    abs(return_tx.total),
    count(return_item.id),
    coalesce(sum(return_item.quantity), 0),
    return_row.created_at
  from public.transaction_returns return_row
  join public.transactions original_tx
    on original_tx.id = return_row.original_transaction_id
  join public.transactions return_tx
    on return_tx.id = return_row.return_transaction_id
  left join public.store_members member_row
    on member_row.id = return_row.member_id
  left join public.transaction_return_items return_item
    on return_item.return_id = return_row.id
  where return_row.store_id = target_store_id
  group by return_row.id, original_tx.transaction_number,
    return_tx.transaction_number, return_tx.total, member_row.name
  order by return_row.created_at desc
  limit greatest(1, least(coalesce(result_limit, 100), 500));
end;
$$;

revoke all on function public.report_client_error(uuid, text, text, text, text, text, text) from public;
revoke all on function public.list_client_error_reports(uuid, integer) from public, anon;
revoke all on function public.list_pos_audit_log(uuid, text, integer) from public, anon;
revoke all on function public.list_pos_returns(uuid, integer) from public, anon;
grant execute on function public.report_client_error(uuid, text, text, text, text, text, text)
  to anon, authenticated;
grant execute on function public.list_client_error_reports(uuid, integer) to authenticated;
grant execute on function public.list_pos_audit_log(uuid, text, integer) to authenticated;
grant execute on function public.list_pos_returns(uuid, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- Duplicate-PIN restore: verify_cashier_pin + save_cashier_profile
-- Bodies verbatim from 20261003 except the marked S2 changes.
-- ---------------------------------------------------------------------------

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
  matching_member_ids uuid[];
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

  -- S2: collect up to two matches. A PIN shared by two active staff
  -- (pre-S2 duplicates) must never resolve to an arbitrary member: sales
  -- and returns would be attributed to the wrong person. Ambiguous
  -- logins count toward the device lockout, are audit-logged for the
  -- owner, and return no session (raising would roll back both writes).
  select array_agg(matched_member.id)
  into matching_member_ids
  from (
    select member_row.id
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
    limit 2
  ) matched_member;

  if coalesce(cardinality(matching_member_ids), 0) > 1 then
    update public.cashier_terminal_devices device_row
    set
      failed_pin_attempts = device_row.failed_pin_attempts + 1,
      pin_locked_until = case
        when device_row.failed_pin_attempts + 1 >= 5 then now() + interval '5 minutes'
        else null
      end
    where device_row.id = matching_device.id;
    perform app.log_pos_audit(
      target_store_id, matching_device.branch_id, 'ambiguous_pin_login',
      'terminal', matching_device.id, matching_device.label, null,
      jsonb_build_object('matching_staff_count', cardinality(matching_member_ids))
    );
    return;
  end if;

  if coalesce(cardinality(matching_member_ids), 0) = 1 then
    select member_row.*
    into matching_member
    from public.store_members member_row
    where member_row.id = matching_member_ids[1];
  end if;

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

  -- S2: restore duplicate-PIN rejection (dropped in the 20261003
  -- rewrite). Bcrypt-compare the supplied PIN against every other ACTIVE
  -- cashier/manager in this store; a shared PIN makes sale/return
  -- attribution arbitrary. Inactive staff may keep an old PIN value.
  -- The advisory lock above serializes concurrent saves for the store.
  if profile_pin is not null and btrim(profile_pin) <> ''
    and coalesce(profile_is_active, true) = true
    and exists (
      select 1
      from public.store_members other_member
      where other_member.store_id = target_store_id
        and other_member.role in ('cashier', 'manager')
        and other_member.is_active = true
        and other_member.pin_code_hash is not null
        and (profile_id is null or other_member.id <> profile_id)
        and extensions.crypt(btrim(profile_pin), other_member.pin_code_hash)
          = other_member.pin_code_hash
    ) then
    raise exception 'DUPLICATE_STAFF_PIN: This PIN is already used by another active staff member in this shop. Give each staff member a unique PIN.';
  end if;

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

  -- S2: diff branch assignments instead of delete-all + reinsert, so the
  -- audit trigger logs only real assignment changes.
  delete from public.store_member_branches branch_access
  where branch_access.member_id = saved_member.id
    and not (branch_access.branch_id = any (normalized_branch_ids));

  insert into public.store_member_branches (store_id, branch_id, member_id)
  select target_store_id, supplied_branch_id, saved_member.id
  from unnest(normalized_branch_ids) supplied_branch_id
  where not exists (
    select 1
    from public.store_member_branches existing_access
    where existing_access.member_id = saved_member.id
      and existing_access.branch_id = supplied_branch_id
  );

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
