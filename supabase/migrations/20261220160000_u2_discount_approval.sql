-- U2 Cashier speed (audit 2026-12-20): manager-PIN-in-place discount
-- approval. Everything else in U2 is frontend-only (wallet QR display,
-- search/frequent, cart-survives-lock, scanner strip, decimal qty,
-- discount %, receipt QR/header).
--
-- A non-manager cashier enters a discount; a manager types their PIN on
-- the same terminal. approve_terminal_discount verifies the manager PIN
-- (branch-scoped, same device lockout counters as verify_cashier_pin)
-- WITHOUT minting/revoking any terminal session -- verify_cashier_pin
-- revokes the device's sessions, which would log the cashier out -- and
-- returns a single-use approval token bound to store + terminal device +
-- cashier + max discount, valid 15 minutes. The sale payload carries the
-- token; record_offline_transaction_branch_unscoped (body from
-- 20261220100000 with only the marked U2 changes) consumes it in the sale
-- transaction and stamps the approving manager into transaction metadata.
-- An offline sale created inside the approval window still settles when
-- it syncs late; a replayed sale returns the existing transaction before
-- the gate, so retries never need a second approval.
--
-- Frontend is tolerant pre-migration: approval reports "unavailable" and
-- the UI says a manager must sign in; unapproved discounts are blocked
-- before queueing. Idempotent: safe to re-run.

create table if not exists public.discount_approvals (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid references public.branches(id) on delete set null,
  device_id uuid not null,
  cashier_member_id uuid not null,
  manager_member_id uuid not null,
  max_discount numeric(14, 2) not null check (max_discount > 0),
  token_hash text not null unique,
  expires_at timestamptz not null,
  used_at timestamptz,
  used_transaction_id uuid,
  used_local_id text,
  created_at timestamptz not null default now()
);
create index if not exists discount_approvals_store_created_idx
  on public.discount_approvals (store_id, created_at desc);
-- No direct policies: access is RPC-only (terminal token / sale wrapper).
alter table public.discount_approvals enable row level security;

create or replace function public.approve_terminal_discount(
  target_store_id uuid,
  terminal_token text,
  manager_pin text,
  discount_amount numeric
)
returns table (
  approval_token text,
  manager_name text,
  max_discount numeric,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  identity_row record;
  matching_manager public.store_members%rowtype;
  matching_manager_ids uuid[];
  raw_token text;
  approval_expiry timestamptz;
begin
  if target_store_id is null
    or terminal_token is null or btrim(terminal_token) = ''
    or manager_pin is null or btrim(manager_pin) = ''
    or discount_amount is null or discount_amount <= 0 then
    raise exception 'A manager PIN and a positive discount are required';
  end if;

  select * into identity_row
  from app.cashier_terminal_identity(target_store_id, terminal_token);
  if identity_row.member_id is null then
    raise exception 'Cashier terminal session is invalid, expired, or does not belong to this shop';
  end if;

  -- Same device lockout as PIN sign-in: approval attempts must not become
  -- a PIN-guessing oracle that bypasses the sign-in lock.
  if exists (
    select 1 from public.cashier_terminal_devices device_row
    where device_row.id = identity_row.device_id
      and device_row.pin_locked_until is not null
      and device_row.pin_locked_until > now()
  ) then
    raise exception 'Cashier PIN is temporarily locked. Try again in a few minutes';
  end if;

  select array_agg(matched_member.id)
  into matching_manager_ids
  from (
    select member_row.id
    from public.store_members member_row
    join public.store_member_branches branch_access
      on branch_access.member_id = member_row.id
      and branch_access.branch_id = identity_row.branch_id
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
    where device_row.id = identity_row.device_id;
    -- Return no row instead of raising: raising would roll back the
    -- failed-attempt increment above (same pattern as verify_cashier_pin).
    return;
  end if;

  select member_row.* into matching_manager
  from public.store_members member_row
  where member_row.id = matching_manager_ids[1];

  update public.cashier_terminal_devices
  set failed_pin_attempts = 0, pin_locked_until = null
  where id = identity_row.device_id;

  raw_token := encode(extensions.gen_random_bytes(32), 'hex');
  approval_expiry := now() + interval '15 minutes';
  insert into public.discount_approvals (
    store_id, branch_id, device_id, cashier_member_id, manager_member_id,
    max_discount, token_hash, expires_at
  ) values (
    target_store_id, identity_row.branch_id, identity_row.device_id,
    identity_row.member_id, matching_manager.id,
    round(discount_amount, 2),
    encode(extensions.digest(raw_token, 'sha256'), 'hex'),
    approval_expiry
  );

  perform app.log_pos_audit(
    target_store_id, identity_row.branch_id, 'discount_approved',
    'terminal', identity_row.device_id, identity_row.terminal_label, null,
    jsonb_build_object(
      'cashierMemberId', identity_row.member_id,
      'managerMemberId', matching_manager.id,
      'managerName', matching_manager.name,
      'maxDiscount', round(discount_amount, 2)
    )
  );

  return query select raw_token, matching_manager.name, round(discount_amount, 2), approval_expiry;
end;
$$;
revoke all on function public.approve_terminal_discount(uuid, text, text, numeric) from public;
grant execute on function public.approve_terminal_discount(uuid, text, text, numeric) to anon, authenticated;

-- Sale wrapper: body from 20261220100000 with only the U2 discount
-- approval gate / consume / metadata changes marked inline.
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
