-- Terminal JWT + Realtime Broadcast for cashier terminals.
--
-- Why Broadcast with a minimal payload instead of Postgres Changes on the
-- base tables:
--   * public.products has a `cost` column and public.open_orders.items
--     carries `unitCost`. The terminal RPCs deliberately strip both
--     (get_terminal_catalog returns cost 0, list_open_orders removes
--     unitCost for non-owners). A SELECT policy for terminal JWTs on those
--     tables would let any cashier read cost directly through the Data API
--     and would put full rows (cost included) into realtime payloads.
--   * public.cash_shifts carries expected/counted cash and variance.
-- So this migration grants NO new access to base tables. Triggers send a
-- private Broadcast containing only {table, operation, store_id, branch_id,
-- row_id} on a per-store / per-branch topic; the client treats it purely as
-- a "refresh now" signal and re-fetches through the existing RPCs, which
-- keep enforcing terminal/branch/cost rules. Polling remains the fallback.
--
-- Topics:
--   pos:store:<store_id>    products (shared store catalog)
--   pos:branch:<branch_id>  open_orders, branch_inventory, cash_shifts
--
-- Who may join (realtime.messages SELECT policy, extension='broadcast'):
--   * Terminal JWT (minted by the mint-terminal-session Edge Function):
--     pos_terminal=true claim, topic matches its store/branch claims, and
--     the staff profile + terminal device are still active in the database
--     at join time (revocation therefore blocks reconnects immediately;
--     an already-joined channel keeps receiving minimal payloads until the
--     20-minute JWT expires or a refreshed JWT is presented).
--   * Owner/platform JWT: app.can_access_store for the topic's store
--     (branch topics resolve branch -> store first).
--   * anon: nothing. No INSERT policy: clients can never broadcast, only
--     database triggers send.
--
-- Transactions are deliberately not broadcast: sales already surface via
-- branch_inventory (stock) and cash_shifts (drawer) changes, and owner
-- sales/reports keep their 45s poll. Broadcasting every sale row would add
-- privacy surface for no till-speed benefit.
--
-- Idempotent: safe to re-run. Rollback: supabase/tests/terminal_realtime_rollback.sql

do $$
begin
  if to_regclass('realtime.messages') is null then
    raise exception 'realtime.messages not found: enable Realtime for this project before applying';
  end if;
  if to_regprocedure('app.cashier_terminal_identity(uuid,text)') is null then
    raise exception 'app.cashier_terminal_identity(uuid,text) not found: apply branch-scoped migrations first';
  end if;
  if to_regclass('public.open_orders') is null
    or to_regclass('public.branch_inventory') is null
    or to_regclass('public.cash_shifts') is null
    or to_regclass('public.products') is null then
    raise exception 'expected POS tables missing: apply earlier migrations first';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 1. Identity lookup for the mint-terminal-session Edge Function.
--    service_role only: anon/authenticated must never call this directly,
--    otherwise anyone holding a session token could probe identity details
--    (the token itself is already the credential for terminal RPCs, but
--    there is no reason to expose a second surface).
-- ---------------------------------------------------------------------------
create or replace function public.get_terminal_session_identity(
  target_store_id uuid,
  terminal_token text
)
returns table (
  session_id uuid,
  device_id uuid,
  terminal_label text,
  member_id uuid,
  member_name text,
  member_role text,
  branch_id uuid,
  branch_name text,
  session_expires_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    identity_row.session_id,
    identity_row.device_id,
    identity_row.terminal_label,
    identity_row.member_id,
    identity_row.member_name,
    identity_row.member_role,
    identity_row.branch_id,
    identity_row.branch_name,
    session_row.expires_at
  from app.cashier_terminal_identity(target_store_id, terminal_token) identity_row
  join public.cashier_terminal_sessions session_row
    on session_row.id = identity_row.session_id
  limit 1;
$$;

revoke all on function public.get_terminal_session_identity(uuid, text)
  from public, anon, authenticated;
grant execute on function public.get_terminal_session_identity(uuid, text)
  to service_role;

-- ---------------------------------------------------------------------------
-- 2. Topic authorization helper used by the realtime.messages policy.
-- ---------------------------------------------------------------------------
create or replace function app.pos_realtime_topic_allowed(requested_topic text)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  claims jsonb;
  topic_store_id uuid;
  topic_branch_id uuid;
  claim_store_id uuid;
  claim_branch_id uuid;
  claim_staff_id uuid;
  claim_terminal_id uuid;
begin
  if requested_topic is null
    or requested_topic !~ '^pos:(store|branch):[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    return false;
  end if;

  begin
    claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  exception when others then
    claims := null;
  end;
  if claims is null then
    return false;
  end if;

  if requested_topic like 'pos:store:%' then
    topic_store_id := substring(requested_topic from 11)::uuid;
  else
    topic_branch_id := substring(requested_topic from 12)::uuid;
    select branch_row.store_id into topic_store_id
    from public.branches branch_row
    where branch_row.id = topic_branch_id;
    if topic_store_id is null then
      return false;
    end if;
  end if;

  -- Terminal JWT path: claims minted by mint-terminal-session only.
  if (claims ->> 'pos_terminal') = 'true' then
    if (claims ->> 'store_id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      or (claims ->> 'branch_id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      or (claims ->> 'staff_id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      or (claims ->> 'terminal_id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      or (claims ->> 'staff_role') not in ('cashier', 'manager') then
      return false;
    end if;
    claim_store_id := (claims ->> 'store_id')::uuid;
    claim_branch_id := (claims ->> 'branch_id')::uuid;
    claim_staff_id := (claims ->> 'staff_id')::uuid;
    claim_terminal_id := (claims ->> 'terminal_id')::uuid;

    if claim_store_id <> topic_store_id then
      return false;
    end if;
    if topic_branch_id is not null and claim_branch_id <> topic_branch_id then
      return false;
    end if;

    -- Re-validate against the database at join time so deactivating the
    -- staff profile, revoking the device, or removing the branch
    -- assignment blocks new joins even before the JWT expires.
    return exists (
      select 1
      from public.store_members member_row
      join public.cashier_terminal_devices device_row
        on device_row.id = claim_terminal_id
        and device_row.store_id = claim_store_id
        and device_row.branch_id = claim_branch_id
        and device_row.is_active = true
        and device_row.revoked_at is null
      join public.store_member_branches branch_access
        on branch_access.member_id = member_row.id
        and branch_access.branch_id = claim_branch_id
        and branch_access.store_id = claim_store_id
      join public.branches branch_row
        on branch_row.id = claim_branch_id
        and branch_row.store_id = claim_store_id
        and branch_row.is_active = true
      join public.platform_clients client_row
        on client_row.store_id = claim_store_id
        and client_row.is_active = true
        and (client_row.trial_ends_at is null or client_row.trial_ends_at >= now())
      where member_row.id = claim_staff_id
        and member_row.store_id = claim_store_id
        and member_row.is_active = true
        and member_row.role = (claims ->> 'staff_role')
    );
  end if;

  -- Owner / platform JWT path. Terminal JWTs never reach here, and their
  -- sub (store_members.id) cannot satisfy can_access_store anyway because
  -- cashier/manager profiles have user_id = null.
  return app.can_access_store(topic_store_id);
end;
$$;

revoke all on function app.pos_realtime_topic_allowed(text) from public, anon;
grant execute on function app.pos_realtime_topic_allowed(text) to authenticated;

-- RLS is already enabled on realtime.messages by Supabase; do not run
-- ALTER TABLE ... ENABLE ROW LEVEL SECURITY here (it fails with 42501 and
-- aborts the migration). Managing policies on it is allowed.
drop policy if exists "pos realtime broadcast read" on realtime.messages;
create policy "pos realtime broadcast read"
on realtime.messages
for select
to authenticated
using (
  extension = 'broadcast'
  and app.pos_realtime_topic_allowed(realtime.topic())
);

-- ---------------------------------------------------------------------------
-- 3. Minimal-payload broadcast triggers.
-- ---------------------------------------------------------------------------
create or replace function app.broadcast_pos_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  row_data jsonb;
  row_store_id text;
  row_branch_id text;
  target_topic text;
begin
  row_data := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  row_store_id := row_data ->> 'store_id';
  row_branch_id := row_data ->> 'branch_id';
  if row_store_id is null then
    return null;
  end if;

  if tg_table_name = 'products' then
    target_topic := 'pos:store:' || row_store_id;
  else
    if row_branch_id is null then
      return null;
    end if;
    target_topic := 'pos:branch:' || row_branch_id;
  end if;

  begin
    perform realtime.send(
      payload => jsonb_build_object(
        'table', tg_table_name,
        'operation', tg_op,
        'store_id', row_store_id,
        'branch_id', row_branch_id,
        -- Row id only (product id for branch_inventory, which has no id
        -- column). Nothing else from the row: clients re-fetch through
        -- the existing protected RPCs.
        'row_id', coalesce(row_data ->> 'id', row_data ->> 'product_id')
      ),
      event => 'pos_change',
      topic => target_topic,
      private => true
    );
  exception when others then
    -- Realtime must never break a sale/hold/shift write (e.g. today's
    -- realtime.messages partition does not exist until a client connects).
    -- Polling covers any missed broadcast.
    null;
  end;
  return null;
end;
$$;

revoke all on function app.broadcast_pos_change() from public, anon, authenticated;

drop trigger if exists broadcast_pos_change on public.open_orders;
create trigger broadcast_pos_change
after insert or update or delete on public.open_orders
for each row execute function app.broadcast_pos_change();

drop trigger if exists broadcast_pos_change on public.products;
create trigger broadcast_pos_change
after insert or update or delete on public.products
for each row execute function app.broadcast_pos_change();

drop trigger if exists broadcast_pos_change on public.branch_inventory;
create trigger broadcast_pos_change
after insert or update or delete on public.branch_inventory
for each row execute function app.broadcast_pos_change();

drop trigger if exists broadcast_pos_change on public.cash_shifts;
create trigger broadcast_pos_change
after insert or update or delete on public.cash_shifts
for each row execute function app.broadcast_pos_change();
