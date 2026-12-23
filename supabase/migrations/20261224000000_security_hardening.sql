-- Security hardening (2026-12-23 security audit, essential fixes).
--
-- Apply AFTER Batch A/B/C (20261223000000/010000/020000). Idempotent:
-- safe to re-run (double paste in the SQL editor is a no-op).
-- No production data is deleted or modified by this migration.
--
-- Fixes:
--  H1  Queued-snapshot price/wholesale/tax variance was honoured for
--      every fresh live sale (createdAt within [now-7d, now+15m]), so a
--      plain cashier could state prices up to 30% below catalog on a
--      live sale and bypass the discount-approval gate. Variance is now
--      honoured only for genuinely old queued sales (created at least
--      15 minutes ago). Fresh sales reprice strictly from the catalog.
--  H2  create_terminal_quick_product raised on a wrong manager PIN,
--      rolling back the failed-attempt increment, so the PIN lockout
--      never engaged (online brute-force oracle). It now returns null,
--      the same pattern mint_manager_approval already uses; the
--      frontend reports "PIN not accepted".
--  H3  process_pos_return_base / get_returnable_transaction_base kept
--      anon+authenticated EXECUTE through a rename (only PUBLIC was
--      revoked). A manager could call the return core directly and
--      bypass branch isolation, wallet validation, khaata posting and
--      return idempotency. Revoked from public, anon, authenticated.
--  M1  Manager approvals (discount + manual item) were validated only
--      against the client-supplied createdAt, which can be backdated
--      up to 7 days: an approval could be banked and spent days later.
--      Approvals now also require now() <= expires_at + 24h (offline
--      sync grace), so banking beyond a day is blocked.
--  M2  app.verify_manager_pin checked the lock then incremented without
--      a row lock; parallel guesses could exceed 5 attempts / 5 min.
--      The device row is now locked FOR UPDATE first (same as
--      verify_cashier_pin).
--  M3  Terminal Lock was UI-only: the 12h session token stayed valid
--      server-side. New lock_terminal_session RPC revokes the session
--      server-side; the frontend calls it on manual/idle lock (unlock
--      already re-verifies the PIN and mints a fresh session). Offline
--      lock cannot reach the server, so the token then remains valid
--      until expiry/revocation -- documented residual risk.
--  L1  Wallet payment-account (QR payload) changes were not
--      audit-logged. A trigger now logs label/method/reference and a
--      QR payload fingerprint (never the full payload).
--  L2  Default-privilege residue: future public functions/tables no
--      longer auto-grant to anon/authenticated/public (the root cause
--      of H3), anon loses all table grants except the public
--      shop_presets read, and the two RLS-no-policy tables
--      (discount_approvals, cash_drawer_events) lose direct grants.
--      Future migrations must grant explicitly (they already do).

-- ---------------------------------------------------------------------
-- H3: revoke the renamed return cores from every client role.
-- ---------------------------------------------------------------------
do $$
begin
  if to_regprocedure('public.process_pos_return_base(uuid,uuid,jsonb,text,text,text)') is not null then
    execute 'revoke all on function public.process_pos_return_base(uuid, uuid, jsonb, text, text, text) from public, anon, authenticated';
  end if;
  if to_regprocedure('public.get_returnable_transaction_base(uuid,text,text)') is not null then
    execute 'revoke all on function public.get_returnable_transaction_base(uuid, text, text) from public, anon, authenticated';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- M2: verify_manager_pin with the device row locked first.
-- (Full redefinition of the Batch C function + FOR UPDATE lock.)
-- ---------------------------------------------------------------------
create or replace function app.verify_manager_pin(
  target_store_id uuid,
  identity_device_id uuid,
  identity_branch_id uuid,
  manager_pin text
)
returns table (manager_id uuid, manager_name text)
language plpgsql
security definer
set search_path = public
as $$
declare
  matching_manager_ids uuid[];
  device_locked_until timestamptz;
begin
  -- Security hardening M2: serialize PIN attempts per device. Without
  -- this row lock, parallel requests each read "not locked" and each
  -- increment, so the 5-attempt lockout can be raced past.
  select device_row.pin_locked_until
  into device_locked_until
  from public.cashier_terminal_devices device_row
  where device_row.id = identity_device_id
  for update;

  if device_locked_until is not null and device_locked_until > now() then
    raise exception 'Cashier PIN is temporarily locked. Try again in a few minutes';
  end if;

  select array_agg(matched_member.id)
  into matching_manager_ids
  from (
    select member_row.id
    from public.store_members member_row
    join public.store_member_branches branch_access
      on branch_access.member_id = member_row.id
      and branch_access.branch_id = identity_branch_id
    join public.platform_clients client_row
      on client_row.store_id = member_row.store_id
    where member_row.store_id = target_store_id
      and member_row.role = 'manager'
      and member_row.is_active = true
      and member_row.pin_code_hash is not null
      and client_row.is_active = true
      and (client_row.trial_ends_at is null or client_row.trial_ends_at >= now())
      and extensions.crypt(manager_pin, member_row.pin_code_hash) = member_row.pin_code_hash
    limit 2
  ) matched_member;

  if coalesce(cardinality(matching_manager_ids), 0) <> 1 then
    update public.cashier_terminal_devices device_row
    set
      failed_pin_attempts = device_row.failed_pin_attempts + 1,
      pin_locked_until = case
        when device_row.failed_pin_attempts + 1 >= 5 then now() + interval '5 minutes'
        else null
      end
    where device_row.id = identity_device_id;
    return;
  end if;

  update public.cashier_terminal_devices
  set failed_pin_attempts = 0, pin_locked_until = null
  where id = identity_device_id;

  return query
  select member_row.id, member_row.name
  from public.store_members member_row
  where member_row.id = matching_manager_ids[1];
end;
$$;
revoke all on function app.verify_manager_pin(uuid, uuid, uuid, text)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- H2: quick-add wrong PIN returns null instead of raising, so the
-- failed-attempt increment commits and the lockout engages.
-- ---------------------------------------------------------------------
do $$
declare
  fn_def text;
  patched text;
begin
  if to_regprocedure('public.create_terminal_quick_product(uuid,text,text,jsonb)') is null then
    raise exception 'Security hardening aborted: quick-add missing. Apply Batch C first.';
  end if;
  select pg_get_functiondef('public.create_terminal_quick_product(uuid,text,text,jsonb)'::regprocedure)
    into fn_def;
  if fn_def like '%Security hardening H2%' then
    return; -- already applied
  end if;
  if position('raise exception ''Manager PIN was not accepted for quick-add'';' in fn_def) = 0 then
    raise exception 'Security hardening aborted: quick-add drifted (PIN gate).';
  end if;
  -- Both raises (missing PIN, wrong PIN) become a null return. The
  -- missing-PIN raise happens before any increment, so returning null
  -- there is also safe and keeps one frontend path.
  patched := replace(fn_def,
    'raise exception ''Manager PIN was not accepted for quick-add'';',
    '-- Security hardening H2: return null, never raise after a failed PIN attempt (raising rolls back the lockout increment).' || chr(10) ||
    '      return null;');
  execute patched;
end $$;
revoke all on function public.create_terminal_quick_product(uuid, text, text, jsonb) from public;
grant execute on function public.create_terminal_quick_product(uuid, text, text, jsonb) to anon, authenticated;

-- ---------------------------------------------------------------------
-- H1: queued-snapshot variance only for genuinely old queued sales.
-- ---------------------------------------------------------------------
do $$
declare
  fn_def text;
  patched text;
begin
  if to_regprocedure('public.record_offline_transaction_base(jsonb,text)') is null then
    raise exception 'Security hardening aborted: sale base missing. Apply Batch B first.';
  end if;
  select pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)
    into fn_def;
  if fn_def like '%Security hardening H1%' then
    return; -- already applied
  end if;
  if position('and now() + interval ''15 minutes'';' in fn_def) = 0 then
    raise exception 'Security hardening aborted: sale base drifted (queued window). Apply Batch B first.';
  end if;
  patched := replace(fn_def,
    'and now() + interval ''15 minutes'';',
    'and now() - interval ''15 minutes'';' || chr(10) ||
    '  -- Security hardening H1: variance (below-catalog price, wholesale' || chr(10) ||
    '  -- gate, tax band) is honoured only when the sale is demonstrably' || chr(10) ||
    '  -- old/queued. A fresh live sale (createdAt ~ now) always reprices' || chr(10) ||
    '  -- strictly from the catalog, so stated prices cannot bypass the' || chr(10) ||
    '  -- discount-approval gate. Backdated payloads still land in the' || chr(10) ||
    '  -- past with price-variance metadata + audit for owner review.');
  execute patched;
end $$;

-- ---------------------------------------------------------------------
-- M1: approvals cannot be banked beyond expires_at + 24h sync grace.
-- Both approval lookups (discount + manual item) share the snippet;
-- replace() patches every occurrence.
-- ---------------------------------------------------------------------
do $$
declare
  fn_def text;
  patched text;
begin
  if to_regprocedure('public.record_offline_transaction_branch_unscoped(jsonb,text)') is null then
    raise exception 'Security hardening aborted: sale wrapper missing. Apply Batch B/C first.';
  end if;
  select pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
    into fn_def;
  if fn_def like '%Security hardening M1%' then
    return; -- already applied
  end if;
  if position('between approval_row.created_at - interval ''2 minutes'' and approval_row.expires_at' in fn_def) = 0 then
    raise exception 'Security hardening aborted: sale wrapper drifted (approval window). Apply Batch B/C first.';
  end if;
  patched := replace(fn_def,
    'between approval_row.created_at - interval ''2 minutes'' and approval_row.expires_at',
    'between approval_row.created_at - interval ''2 minutes'' and approval_row.expires_at' || chr(10) ||
    '        -- Security hardening M1: createdAt is client-supplied and can' || chr(10) ||
    '        -- be backdated; an approval also dies 24h after expiry (sync' || chr(10) ||
    '        -- grace for genuinely queued offline sales).' || chr(10) ||
    '        and now() <= approval_row.expires_at + interval ''24 hours''');
  execute patched;
end $$;

-- ---------------------------------------------------------------------
-- M3: server-side terminal lock (revoke the session token).
-- ---------------------------------------------------------------------
create or replace function public.lock_terminal_session(
  target_store_id uuid,
  terminal_token text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  revoked_count integer;
begin
  if target_store_id is null
    or terminal_token is null or btrim(terminal_token) = '' then
    return false;
  end if;
  update public.cashier_terminal_sessions session_row
  set revoked_at = now()
  where session_row.store_id = target_store_id
    and session_row.token_hash = encode(extensions.digest(terminal_token, 'sha256'), 'hex')
    and session_row.revoked_at is null;
  get diagnostics revoked_count = row_count;
  return revoked_count > 0;
end;
$$;
revoke all on function public.lock_terminal_session(uuid, text) from public;
grant execute on function public.lock_terminal_session(uuid, text) to anon, authenticated;

-- ---------------------------------------------------------------------
-- L1: audit-log wallet payment-account changes (QR fingerprint only).
-- ---------------------------------------------------------------------
create or replace function app.audit_store_payment_account_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform app.log_pos_audit(
    coalesce(new.store_id, old.store_id),
    coalesce(new.branch_id, old.branch_id),
    case
      when tg_op = 'INSERT' then 'payment_account_created'
      when tg_op = 'DELETE' then 'payment_account_deleted'
      else 'payment_account_updated'
    end,
    'store_payment_account',
    coalesce(new.id, old.id),
    coalesce(new.label, old.label),
    case when tg_op = 'INSERT' then null else jsonb_build_object(
      'label', old.label,
      'method', old.method,
      'accountReference', old.account_reference,
      'isDefault', old.is_default,
      'isActive', old.is_active,
      'qrPayloadSha256', case when old.qr_payload is null then null
        else encode(extensions.digest(old.qr_payload, 'sha256'), 'hex') end
    ) end,
    case when tg_op = 'DELETE' then null else jsonb_build_object(
      'label', new.label,
      'method', new.method,
      'accountReference', new.account_reference,
      'isDefault', new.is_default,
      'isActive', new.is_active,
      'qrPayloadSha256', case when new.qr_payload is null then null
        else encode(extensions.digest(new.qr_payload, 'sha256'), 'hex') end
    ) end
  );
  return coalesce(new, old);
end;
$$;
revoke all on function app.audit_store_payment_account_change()
  from public, anon, authenticated;

drop trigger if exists audit_store_payment_account_change
  on public.store_payment_accounts;
create trigger audit_store_payment_account_change
after insert or update or delete on public.store_payment_accounts
for each row execute function app.audit_store_payment_account_change();

-- ---------------------------------------------------------------------
-- L2: default-privilege residue + direct table grants.
-- ---------------------------------------------------------------------
-- Future objects created by the migration role in public no longer
-- auto-grant to client roles. Every RPC/table migration already grants
-- explicitly; service_role is unaffected.
alter default privileges in schema public
  revoke execute on functions from public, anon, authenticated;
alter default privileges in schema public
  revoke all on tables from public, anon, authenticated;
alter default privileges in schema public
  revoke all on sequences from public, anon, authenticated;

-- Anon keeps only the intentional public shop_presets read. RLS already
-- denied anon everywhere else; this removes the grant residue so a
-- future permissive policy cannot silently expose a table.
revoke all on all tables in schema public from anon;
grant select on public.shop_presets to anon;

-- RLS-with-no-policy tables must also carry no direct client grants.
do $$
begin
  if to_regclass('public.discount_approvals') is not null then
    execute 'revoke all on table public.discount_approvals from public, anon, authenticated';
  end if;
  if to_regclass('public.cash_drawer_events') is not null then
    execute 'revoke all on table public.cash_drawer_events from public, anon, authenticated';
  end if;
end $$;
