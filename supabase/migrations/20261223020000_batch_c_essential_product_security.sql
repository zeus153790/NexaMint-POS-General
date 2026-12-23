-- Batch C (2026-12-23 audit essential product/security): manual-item
-- manager gate, owner selling with an owner cash shift, unknown-barcode
-- quick-add from a terminal, and the anon EXECUTE revoke sweep (12 RPCs).
--
-- Apply AFTER Batch A (20261223000000) and Batch B (20261223010000): the
-- sale-wrapper patches below are exact-snippet replacements on the Batch B
-- definition of record_offline_transaction_branch_unscoped and abort
-- loudly on drift instead of guessing. Idempotent: safe to re-run
-- (double paste in the SQL editor is a no-op).
--
-- Frontend-before-migration is order-safe: cashier manual items and
-- quick-add report "unavailable" and stay blocked (never silently
-- allowed), owner sales queue and retry, price-check is frontend-only.

-- ---------------------------------------------------------------------
-- 1. Manager approvals gain a purpose: 'discount' (existing) and
--    'manual_item'. max_discount is the max approved amount for either.
-- ---------------------------------------------------------------------
alter table public.discount_approvals
  add column if not exists purpose text not null default 'discount';
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'discount_approvals_purpose_check'
      and conrelid = 'public.discount_approvals'::regclass
  ) then
    alter table public.discount_approvals
      add constraint discount_approvals_purpose_check
      check (purpose in ('discount', 'manual_item'));
  end if;
end $$;


-- Verify a manager PIN on this terminal (branch-scoped, lockout-shared).
-- Returns the manager row fields, or no row on wrong/ambiguous PIN.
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
begin
  if exists (
    select 1 from public.cashier_terminal_devices device_row
    where device_row.id = identity_device_id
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

-- Shared manager-PIN approval mint. Same lockout counters as PIN sign-in
-- so approval attempts cannot become a PIN-guessing oracle. Returns no
-- row on a wrong/ambiguous PIN (raising would roll back the failed
-- attempt increment, same pattern as verify_cashier_pin).
create or replace function app.mint_manager_approval(
  target_store_id uuid,
  terminal_token text,
  manager_pin text,
  approved_amount numeric,
  approval_purpose text
)
returns table (
  approval_token text,
  manager_name text,
  max_amount numeric,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  identity_row record;
  matching_manager_id uuid;
  matching_manager_name text;
  raw_token text;
  approval_expiry timestamptz;
begin
  if target_store_id is null
    or terminal_token is null or btrim(terminal_token) = ''
    or manager_pin is null or btrim(manager_pin) = ''
    or approved_amount is null or approved_amount <= 0
    or approval_purpose not in ('discount', 'manual_item') then
    raise exception 'A manager PIN and a positive amount are required';
  end if;

  select * into identity_row
  from app.cashier_terminal_identity(target_store_id, terminal_token);
  if identity_row.member_id is null then
    raise exception 'Cashier terminal session is invalid, expired, or does not belong to this shop';
  end if;

  select verified.manager_id, verified.manager_name
  into matching_manager_id, matching_manager_name
  from app.verify_manager_pin(
    target_store_id, identity_row.device_id, identity_row.branch_id, manager_pin
  ) verified;
  if matching_manager_id is null then
    return;
  end if;

  raw_token := encode(extensions.gen_random_bytes(32), 'hex');
  approval_expiry := now() + interval '15 minutes';
  insert into public.discount_approvals (
    store_id, branch_id, device_id, cashier_member_id, manager_member_id,
    max_discount, token_hash, expires_at, purpose
  ) values (
    target_store_id, identity_row.branch_id, identity_row.device_id,
    identity_row.member_id, matching_manager_id,
    round(approved_amount, 2),
    encode(extensions.digest(raw_token, 'sha256'), 'hex'),
    approval_expiry, approval_purpose
  );

  perform app.log_pos_audit(
    target_store_id, identity_row.branch_id,
    case when approval_purpose = 'manual_item'
      then 'manual_item_approved' else 'discount_approved' end,
    'terminal', identity_row.device_id, identity_row.terminal_label, null,
    jsonb_build_object(
      'cashierMemberId', identity_row.member_id,
      'managerMemberId', matching_manager_id,
      'managerName', matching_manager_name,
      'maxAmount', round(approved_amount, 2),
      'purpose', approval_purpose
    )
  );

  return query select raw_token, matching_manager_name, round(approved_amount, 2), approval_expiry;
end;
$$;
revoke all on function app.mint_manager_approval(uuid, text, text, numeric, text)
  from public, anon, authenticated;

-- Discount approval now delegates to the shared mint (same signature,
-- same return shape as U2).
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
begin
  return query
  select minted.approval_token, minted.manager_name, minted.max_amount, minted.expires_at
  from app.mint_manager_approval(
    target_store_id, terminal_token, manager_pin, discount_amount, 'discount'
  ) minted;
end;
$$;
revoke all on function public.approve_terminal_discount(uuid, text, text, numeric) from public;
grant execute on function public.approve_terminal_discount(uuid, text, text, numeric) to anon, authenticated;

-- Manual-item approval: a plain cashier may only ring manual lines when
-- a manager PIN approves the manual total for this sale. The token is
-- single-use, bound to store + terminal + cashier + amount, 15 minutes,
-- and consumed by the sale wrapper below.
create or replace function public.approve_terminal_manual_item(
  target_store_id uuid,
  terminal_token text,
  manager_pin text,
  manual_amount numeric
)
returns table (
  approval_token text,
  manager_name text,
  max_amount numeric,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  select minted.approval_token, minted.manager_name, minted.max_amount, minted.expires_at
  from app.mint_manager_approval(
    target_store_id, terminal_token, manager_pin, manual_amount, 'manual_item'
  ) minted;
end;
$$;
revoke all on function public.approve_terminal_manual_item(uuid, text, text, numeric) from public;
grant execute on function public.approve_terminal_manual_item(uuid, text, text, numeric) to anon, authenticated;

-- ---------------------------------------------------------------------
-- 2. Owner cash shifts. A shift is either a terminal shift
--    (device + member) or an owner shift (owner_user_id + branch).
-- ---------------------------------------------------------------------
alter table public.cash_shifts
  add column if not exists owner_user_id uuid;
alter table public.cash_shifts
  alter column device_id drop not null;
alter table public.cash_shifts
  alter column member_id drop not null;
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'cash_shifts_actor_check'
      and conrelid = 'public.cash_shifts'::regclass
  ) then
    alter table public.cash_shifts
      add constraint cash_shifts_actor_check check (
        (device_id is not null and member_id is not null)
        or owner_user_id is not null
      );
  end if;
end $$;
create unique index if not exists idx_cash_shifts_one_open_owner
  on public.cash_shifts (store_id, branch_id, owner_user_id)
  where status = 'open' and owner_user_id is not null;

create or replace function public.get_active_owner_cash_shift(
  target_store_id uuid,
  target_branch_id uuid default null
)
returns table (
  id uuid,
  store_id uuid,
  branch_id uuid,
  branch_name text,
  opened_at timestamptz,
  opening_float numeric,
  expected_cash numeric,
  status text,
  note text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_branch_id uuid;
begin
  if target_store_id is null or auth.uid() is null
    or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can view the owner cash shift';
  end if;
  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);
  return query
  select shift_row.id, shift_row.store_id, shift_row.branch_id, branch_row.name,
    shift_row.opened_at, shift_row.opening_float,
    coalesce(app.cash_shift_expected_cash(shift_row.id), shift_row.opening_float),
    shift_row.status, shift_row.note
  from public.cash_shifts shift_row
  join public.branches branch_row on branch_row.id = shift_row.branch_id
  where shift_row.store_id = target_store_id
    and shift_row.branch_id = resolved_branch_id
    and shift_row.owner_user_id = auth.uid()
    and shift_row.status = 'open'
  order by shift_row.opened_at desc
  limit 1;
end;
$$;
revoke all on function public.get_active_owner_cash_shift(uuid, uuid) from public, anon;
grant execute on function public.get_active_owner_cash_shift(uuid, uuid) to authenticated;

create or replace function public.open_owner_cash_shift(
  target_store_id uuid,
  target_branch_id uuid default null,
  opening_float_value numeric default 0,
  note_value text default null
)
returns table (
  id uuid,
  store_id uuid,
  branch_id uuid,
  branch_name text,
  opened_at timestamptz,
  opening_float numeric,
  expected_cash numeric,
  status text,
  note text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_branch_id uuid;
  existing_shift_id uuid;
  new_shift_id uuid;
begin
  if target_store_id is null or auth.uid() is null
    or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can open an owner cash shift';
  end if;
  if coalesce(opening_float_value, 0) < 0 then
    raise exception 'Opening float cannot be negative';
  end if;
  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);

  select shift_row.id into existing_shift_id
  from public.cash_shifts shift_row
  where shift_row.store_id = target_store_id
    and shift_row.branch_id = resolved_branch_id
    and shift_row.owner_user_id = auth.uid()
    and shift_row.status = 'open'
  for update;
  if existing_shift_id is not null then
    -- Idempotent: opening twice returns the shift already open.
    return query select * from public.get_active_owner_cash_shift(target_store_id, resolved_branch_id);
    return;
  end if;

  insert into public.cash_shifts (
    store_id, branch_id, owner_user_id, opening_float, note, status
  ) values (
    target_store_id, resolved_branch_id, auth.uid(),
    round(coalesce(opening_float_value, 0), 2),
    nullif(btrim(coalesce(note_value, '')), ''), 'open'
  )
  returning cash_shifts.id into new_shift_id;

  perform app.log_pos_audit(
    target_store_id, resolved_branch_id, 'owner_shift_opened',
    'cash_shift', new_shift_id, 'Shop owner', null,
    jsonb_build_object('openingFloat', round(coalesce(opening_float_value, 0), 2))
  );

  return query select * from public.get_active_owner_cash_shift(target_store_id, resolved_branch_id);
end;
$$;
revoke all on function public.open_owner_cash_shift(uuid, uuid, numeric, text) from public, anon;
grant execute on function public.open_owner_cash_shift(uuid, uuid, numeric, text) to authenticated;

create or replace function public.close_owner_cash_shift(
  target_store_id uuid,
  target_shift_id uuid,
  counted_cash_value numeric,
  note_value text default null
)
returns table (
  id uuid,
  expected_cash numeric,
  counted_cash numeric,
  variance numeric,
  closed_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  shift_row public.cash_shifts%rowtype;
  expected_value numeric;
begin
  if target_store_id is null or auth.uid() is null
    or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can close the owner cash shift';
  end if;
  if counted_cash_value is null or counted_cash_value < 0 then
    raise exception 'Counted cash cannot be negative';
  end if;
  select * into shift_row
  from public.cash_shifts candidate
  where candidate.id = target_shift_id
    and candidate.store_id = target_store_id
    and candidate.owner_user_id = auth.uid()
  for update;
  if shift_row.id is null then
    raise exception 'Owner cash shift was not found for this shop';
  end if;
  if shift_row.status = 'closed' then
    return query select shift_row.id, shift_row.expected_cash,
      shift_row.counted_cash, shift_row.variance, shift_row.closed_at;
    return;
  end if;
  expected_value := coalesce(app.cash_shift_expected_cash(shift_row.id), shift_row.opening_float);
  update public.cash_shifts candidate
  set status = 'closed',
      expected_cash = expected_value,
      counted_cash = round(counted_cash_value, 2),
      variance = round(counted_cash_value, 2) - expected_value,
      note = coalesce(nullif(btrim(coalesce(note_value, '')), ''), candidate.note),
      closed_at = now()
  where candidate.id = shift_row.id
  returning candidate.id, candidate.expected_cash, candidate.counted_cash,
    candidate.variance, candidate.closed_at
  into id, expected_cash, counted_cash, variance, closed_at;

  perform app.log_pos_audit(
    target_store_id, shift_row.branch_id, 'owner_shift_closed',
    'cash_shift', shift_row.id, 'Shop owner', null,
    jsonb_build_object(
      'expectedCash', expected_value,
      'countedCash', round(counted_cash_value, 2),
      'variance', round(counted_cash_value, 2) - expected_value
    )
  );
  return next;
end;
$$;
revoke all on function public.close_owner_cash_shift(uuid, uuid, numeric, text) from public, anon;
grant execute on function public.close_owner_cash_shift(uuid, uuid, numeric, text) to authenticated;

-- Owner shifts must appear in the shared shift list (member/device joins
-- become left joins; owner rows label as Shop owner / Owner device).
create or replace function public.list_store_cash_shifts(
  target_store_id uuid,
  target_branch_id uuid default null,
  terminal_token text default null,
  include_closed boolean default false
)
returns table (
  id uuid,
  store_id uuid,
  branch_id uuid,
  branch_name text,
  member_id uuid,
  cashier_name text,
  terminal_label text,
  opened_at timestamptz,
  opening_float numeric,
  expected_cash numeric,
  counted_cash numeric,
  variance numeric,
  status text,
  note text,
  closed_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  terminal_identity record;
  scoped_branch_id uuid := target_branch_id;
  is_store_manager boolean := false;
begin
  if target_store_id is null then
    raise exception 'A valid store is required';
  end if;

  if auth.uid() is not null then
    is_store_manager := app.is_platform_admin() or exists (
      select 1 from public.stores store_row
      where store_row.id = target_store_id
        and store_row.owner_user_id = auth.uid()
    );
  end if;

  select * into terminal_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);

  if not is_store_manager then
    if terminal_identity.device_id is null then
      raise exception 'A valid owner or staff terminal session is required';
    end if;
    if scoped_branch_id is not null and scoped_branch_id <> terminal_identity.branch_id then
      raise exception 'This terminal can only view shifts for its assigned branch';
    end if;
    scoped_branch_id := terminal_identity.branch_id;
  elsif scoped_branch_id is not null and not exists (
    select 1 from public.branches branch_row
    where branch_row.id = scoped_branch_id
      and branch_row.store_id = target_store_id
  ) then
    raise exception 'Branch does not belong to this store';
  end if;

  return query
  select
    shift_row.id,
    shift_row.store_id,
    shift_row.branch_id,
    branch_row.name,
    shift_row.member_id,
    coalesce(member_row.name, case when shift_row.owner_user_id is not null then 'Shop owner' end),
    coalesce(device_row.label, case when shift_row.owner_user_id is not null then 'Owner device' end),
    shift_row.opened_at,
    shift_row.opening_float,
    coalesce(
      case when shift_row.status = 'open' then app.cash_shift_expected_cash(shift_row.id) end,
      shift_row.expected_cash,
      shift_row.opening_float
    ),
    shift_row.counted_cash,
    shift_row.variance,
    shift_row.status,
    shift_row.note,
    shift_row.closed_at
  from public.cash_shifts shift_row
  join public.branches branch_row
    on branch_row.id = shift_row.branch_id
    and branch_row.store_id = target_store_id
  left join public.store_members member_row
    on member_row.id = shift_row.member_id
    and member_row.store_id = target_store_id
  left join public.cashier_terminal_devices device_row
    on device_row.id = shift_row.device_id
    and device_row.store_id = target_store_id
  where shift_row.store_id = target_store_id
    and (scoped_branch_id is null or shift_row.branch_id = scoped_branch_id)
    and (include_closed or shift_row.status = 'open')
    and (
      is_store_manager
      or (terminal_identity.member_role = 'manager' and shift_row.branch_id = terminal_identity.branch_id)
      or (shift_row.branch_id = terminal_identity.branch_id and shift_row.member_id = terminal_identity.member_id)
    )
  order by (shift_row.status = 'open') desc, shift_row.opened_at desc
  limit 100;
end;
$$;
revoke all on function public.list_store_cash_shifts(uuid, uuid, text, boolean) from public;
grant execute on function public.list_store_cash_shifts(uuid, uuid, text, boolean) to anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. Unknown-barcode quick-add from a terminal. A manager terminal may
--    create directly; a plain cashier needs a manager PIN (same lockout
--    counters). Minimal product: name, price, barcode = scanned code,
--    opening stock at this terminal's branch. Idempotent by product id.
-- ---------------------------------------------------------------------
create or replace function public.create_terminal_quick_product(
  target_store_id uuid,
  terminal_token text,
  manager_pin text,
  product_payload jsonb
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  identity_row record;
  target_product_id uuid;
  product_name text;
  product_barcode text;
  product_price numeric;
  opening_stock numeric;
  existing_store_id uuid;
  approving_manager_id uuid;
  approving_manager_name text;
begin
  if target_store_id is null or product_payload is null then
    raise exception 'Quick-add product payload is missing';
  end if;
  select * into identity_row
  from app.cashier_terminal_identity(target_store_id, terminal_token);
  if identity_row.member_id is null then
    raise exception 'Cashier terminal session is invalid, expired, or does not belong to this shop';
  end if;

  if identity_row.member_role <> 'manager' then
    -- Plain cashier: a manager PIN on this terminal authorizes the
    -- catalog entry. Wrong PIN returns through the same lockout path
    -- as approvals.
    if manager_pin is null or btrim(manager_pin) = '' then
      raise exception 'Manager PIN was not accepted for quick-add';
    end if;
    select verified.manager_id, verified.manager_name
    into approving_manager_id, approving_manager_name
    from app.verify_manager_pin(
      target_store_id, identity_row.device_id, identity_row.branch_id, manager_pin
    ) verified;
    if approving_manager_id is null then
      raise exception 'Manager PIN was not accepted for quick-add';
    end if;
  end if;

  target_product_id := nullif(product_payload ->> 'id', '')::uuid;
  product_name := btrim(coalesce(product_payload ->> 'name', ''));
  product_barcode := nullif(btrim(coalesce(product_payload ->> 'barcode', '')), '');
  product_price := coalesce(nullif(product_payload ->> 'price', '')::numeric, 0);
  opening_stock := coalesce(nullif(product_payload ->> 'stock', '')::numeric, 0);
  if target_product_id is null or product_name = '' or product_barcode is null then
    raise exception 'Quick-add needs a product id, name, and barcode';
  end if;
  if product_price <= 0 or opening_stock < 0 then
    raise exception 'Quick-add price must be positive and stock cannot be negative';
  end if;

  select product_row.store_id into existing_store_id
  from public.products product_row
  where product_row.id = target_product_id;
  if found then
    if existing_store_id <> target_store_id then
      raise exception 'Product id belongs to another store';
    end if;
    return target_product_id;
  end if;

  if exists (
    select 1 from public.products product_row
    where product_row.store_id = target_store_id
      and (lower(product_row.sku) = lower(product_barcode)
        or lower(product_row.barcode) = lower(product_barcode)
        or lower(product_row.qr_code) = lower(product_barcode))
    union all
    select 1 from public.product_variants variant_row
    where variant_row.store_id = target_store_id
      and (lower(variant_row.sku) = lower(product_barcode)
        or lower(variant_row.barcode) = lower(product_barcode))
  ) then
    raise exception 'This barcode already belongs to another item in this shop';
  end if;

  insert into public.products (
    id, store_id, counter_id, name, sku, barcode, price, cost, stock,
    low_stock_threshold, tracking_modes, custom_fields
  ) values (
    target_product_id, target_store_id, null, product_name,
    product_barcode, product_barcode, product_price, 0, opening_stock,
    0, array['simple']::text[],
    jsonb_build_object('color', '#0f766e', 'category', 'General', 'quickAdded', true)
  );

  -- Branch stock: the seed trigger created 0 rows for every branch and
  -- the inventory-movement trigger credits this terminal's branch from
  -- the opening-stock movement below (same path as owner product create).

  if opening_stock > 0 then
    insert into public.inventory_movements (
      store_id, branch_id, product_id, movement_type,
      quantity_change, quantity_after, reason
    ) values (
      target_store_id, identity_row.branch_id, target_product_id,
      'purchase', opening_stock, opening_stock, 'Quick-add opening stock'
    );
  end if;

  perform app.log_pos_audit(
    target_store_id, identity_row.branch_id, 'quick_add_product',
    'product', target_product_id, product_name, null,
    jsonb_build_object(
      'barcode', product_barcode,
      'price', product_price,
      'openingStock', opening_stock,
      'cashierMemberId', identity_row.member_id,
      'managerName', approving_manager_name
    )
  );
  return target_product_id;
end;
$$;
revoke all on function public.create_terminal_quick_product(uuid, text, text, jsonb) from public;
grant execute on function public.create_terminal_quick_product(uuid, text, text, jsonb) to anon, authenticated;

-- ---------------------------------------------------------------------
-- 4. Sale wrapper patches (exact snippets on the Batch B definition):
--    owner selling, manual-item gate, purpose-filtered approvals.
-- ---------------------------------------------------------------------
do $$
declare
  fn_def text;
  patched text;
begin
  if to_regprocedure('public.record_offline_transaction_branch_unscoped(jsonb,text)') is null then
    raise exception 'Batch C aborted: sale wrapper missing. Apply earlier migrations first.';
  end if;
  select pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
    into fn_def;
  if fn_def like '%Batch C owner/manual gate%' then
    return; -- already applied (double paste)
  end if;
  patched := fn_def;

  -- 4a. Declare owner/manual locals.
  if position('credit_customer_row public.customers%rowtype;' in patched) = 0 then
    raise exception 'Batch C aborted: sale wrapper drifted (locals). Apply Batch B first.';
  end if;
  patched := replace(patched,
    'credit_customer_row public.customers%rowtype;',
    'credit_customer_row public.customers%rowtype;' || chr(10) ||
    '  -- Batch C owner/manual gate' || chr(10) ||
    '  is_owner_sale boolean := false;' || chr(10) ||
    '  manual_total numeric := 0;' || chr(10) ||
    '  manual_approval_id uuid;' || chr(10) ||
    '  manual_approval_manager_id uuid;' || chr(10) ||
    '  manual_approval_manager_name text;');

  -- 4b. Identity: owner-authenticated sale without a terminal token.
  if position('Sales must be completed from a registered cashier terminal with an open cash shift' in patched) = 0 then
    raise exception 'Batch C aborted: sale wrapper drifted (identity). Apply Batch B first.';
  end if;
  patched := replace(patched,
$old$  if terminal_token is null or btrim(terminal_token) = '' then
    raise exception 'Sales must be completed from a registered cashier terminal with an open cash shift';
  end if;

  select identity_row.device_id, identity_row.member_id, identity_row.member_name, identity_row.member_role, identity_row.branch_id
  into verified_device_id, verified_member_id, verified_member_name, verified_member_role, verified_branch_id
  from app.cashier_terminal_identity(target_store_id, terminal_token) identity_row;

  if verified_member_id is null then
    raise exception 'Cashier terminal session is invalid, expired, or does not belong to this shop';
  end if;$old$,
$new$  if terminal_token is null or btrim(terminal_token) = '' then
    -- Batch C owner selling: the shop owner sells from their own
    -- authenticated session with an owner cash shift (validated below).
    -- No terminal token means no cashier identity is borrowed.
    if auth.uid() is null or not app.can_manage_store_staff(target_store_id) then
      raise exception 'Sales must be completed from a registered cashier terminal with an open cash shift';
    end if;
    is_owner_sale := true;
    verified_member_role := 'manager';
    verified_member_name := 'Shop owner';
    verified_branch_id := app.resolve_store_branch(
      target_store_id,
      case when coalesce(transaction_payload ->> 'branchId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (transaction_payload ->> 'branchId')::uuid else null end
    );
  else
    select identity_row.device_id, identity_row.member_id, identity_row.member_name, identity_row.member_role, identity_row.branch_id
    into verified_device_id, verified_member_id, verified_member_name, verified_member_role, verified_branch_id
    from app.cashier_terminal_identity(target_store_id, terminal_token) identity_row;

    if verified_member_id is null then
      raise exception 'Cashier terminal session is invalid, expired, or does not belong to this shop';
    end if;
  end if;$new$);

  -- 4c. Discount approvals only count for discounts.
  if position('and approval_row.max_discount >= stated_discount' in patched) = 0 then
    raise exception 'Batch C aborted: sale wrapper drifted (discount gate). Apply Batch B first.';
  end if;
  patched := replace(patched,
    'and approval_row.max_discount >= stated_discount',
    'and approval_row.purpose = ''discount''' || chr(10) ||
    '      and approval_row.max_discount >= stated_discount');

  -- 4d. Manual-item gate, inserted before the cash-shift requirement.
  if position('An open cash shift is required before a cashier can complete a sale' in patched) = 0 then
    raise exception 'Batch C aborted: sale wrapper drifted (shift gate). Apply Batch B first.';
  end if;
  patched := replace(patched,
$old$  if coalesce(transaction_payload ->> 'cashShiftId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'An open cash shift is required before a cashier can complete a sale';
  end if;$old$,
$new$  -- Batch C manual-item gate: manual lines (no catalog product) are the
  -- shrinkage path. The module must be enabled for every seller, and a
  -- plain cashier needs a single-use manager approval covering the
  -- manual total. Owner/manager sellers are direct. Every manual sale
  -- is audit-logged below with the seller and approver.
  select coalesce(sum(
      coalesce(nullif(entry ->> 'quantity', '')::numeric, 0)
      * coalesce(nullif(entry ->> 'unitPrice', '')::numeric, 0)), 0)
  into manual_total
  from jsonb_array_elements(coalesce(transaction_payload -> 'items', '[]'::jsonb)) as entry
  where coalesce(entry ->> 'productId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  if manual_total > 0 or exists (
    select 1
    from jsonb_array_elements(coalesce(transaction_payload -> 'items', '[]'::jsonb)) as entry
    where coalesce(entry ->> 'productId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) then
    if not app.store_has_module(target_store_id, 'manual_sales') then
      raise exception 'Manual items are not enabled for this shop';
    end if;
    if verified_member_role <> 'manager' then
      select approval_row.id, approval_row.manager_member_id, manager_row.name
      into manual_approval_id, manual_approval_manager_id, manual_approval_manager_name
      from public.discount_approvals approval_row
      join public.store_members manager_row
        on manager_row.id = approval_row.manager_member_id
      where approval_row.store_id = target_store_id
        and approval_row.device_id = verified_device_id
        and approval_row.cashier_member_id = verified_member_id
        and approval_row.purpose = 'manual_item'
        and approval_row.token_hash = encode(
          extensions.digest(coalesce(transaction_payload ->> 'manualApprovalToken', ''), 'sha256'), 'hex')
        and approval_row.max_discount >= manual_total
        and approval_row.used_at is null
        and coalesce(nullif(transaction_payload ->> 'createdAt', '')::timestamptz, now())
          between approval_row.created_at - interval '2 minutes' and approval_row.expires_at
      for update of approval_row;
      if manual_approval_id is null then
        raise exception 'Manual item needs manager approval before payment';
      end if;
    end if;
  end if;

  if coalesce(transaction_payload ->> 'cashShiftId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'An open cash shift is required before completing a sale';
  end if;$new$);

  -- 4e. Shift ownership: owner shift vs terminal shift.
  if position('and shift_row.device_id = verified_device_id' in patched) = 0 then
    raise exception 'Batch C aborted: sale wrapper drifted (shift lookup). Apply Batch B first.';
  end if;
  patched := replace(patched,
$old$  where shift_row.id = target_shift_id
    and shift_row.store_id = target_store_id
    and shift_row.device_id = verified_device_id
    and shift_row.member_id = verified_member_id
  for update;$old$,
$new$  where shift_row.id = target_shift_id
    and shift_row.store_id = target_store_id
    and (
      (is_owner_sale and shift_row.owner_user_id = auth.uid()
        and shift_row.branch_id = verified_branch_id)
      or (not is_owner_sale
        and shift_row.device_id = verified_device_id
        and shift_row.member_id = verified_member_id)
    )
  for update;$new$);
  if position('owner_user_id = auth.uid()' in patched) = 0 then
    raise exception 'Batch C aborted: shift ownership patch did not apply.';
  end if;

  -- 4f. Metadata stamps for owner/manual attribution.
  if position('''discountApprovedByName'', discount_approval_manager_name,' in patched) = 0 then
    raise exception 'Batch C aborted: sale wrapper drifted (metadata). Apply Batch B first.';
  end if;
  patched := replace(patched,
    '''discountApprovedByName'', discount_approval_manager_name,',
    '''discountApprovedByName'', discount_approval_manager_name,' || chr(10) ||
    '      ''ownerSale'', is_owner_sale,' || chr(10) ||
    '      ''manualTotal'', manual_total,' || chr(10) ||
    '      ''manualApprovedByMemberId'', manual_approval_manager_id,' || chr(10) ||
    '      ''manualApprovedByName'', manual_approval_manager_name,');

  -- 4g. Consume the manual approval + audit every manual sale.
  if position('where approval_row.id = discount_approval_id;' in patched) = 0 then
    raise exception 'Batch C aborted: sale wrapper drifted (approval consume). Apply Batch B first.';
  end if;
  patched := replace(patched,
$old$    where approval_row.id = discount_approval_id;
  end if;$old$,
$new$    where approval_row.id = discount_approval_id;
  end if;

  if manual_approval_id is not null then
    update public.discount_approvals approval_row
    set used_at = now(),
        used_transaction_id = inserted_transaction_id,
        used_local_id = payload_local_id
    where approval_row.id = manual_approval_id;
  end if;
  if manual_total > 0 then
    perform app.log_pos_audit(
      target_store_id, verified_branch_id, 'manual_item_sale',
      'transaction', inserted_transaction_id, verified_member_name, null,
      jsonb_build_object(
        'manualTotal', manual_total,
        'sellerMemberId', verified_member_id,
        'sellerRole', verified_member_role,
        'ownerSale', is_owner_sale,
        'approvedByMemberId', manual_approval_manager_id,
        'approvedByName', manual_approval_manager_name,
        'items', (
          select coalesce(jsonb_agg(jsonb_build_object(
            'name', entry ->> 'productName',
            'quantity', coalesce(nullif(entry ->> 'quantity', '')::numeric, 0),
            'unitPrice', coalesce(nullif(entry ->> 'unitPrice', '')::numeric, 0)
          )), '[]'::jsonb)
          from jsonb_array_elements(coalesce(transaction_payload -> 'items', '[]'::jsonb)) as entry
          where coalesce(entry ->> 'productId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        )
      )
    );
  end if;$new$);

  if patched = fn_def
    or position('is_owner_sale := true' in patched) = 0
    or position('Manual item needs manager approval' in patched) = 0
    or position('manual_item_sale' in patched) = 0
    or position('''ownerSale'', is_owner_sale' in patched) = 0 then
    raise exception 'Batch C aborted: sale wrapper patch incomplete.';
  end if;
  execute patched;
end $$;
revoke all on function public.record_offline_transaction_branch_unscoped(jsonb, text)
  from public, anon, authenticated;

-- Wholesale tier: the owner seller counts as manager-equivalent in the
-- base pricing gate (terminal_role is null without a terminal token).
do $$
declare
  fn_def text;
  patched text;
begin
  if to_regprocedure('public.record_offline_transaction_base(jsonb,text)') is null then
    raise exception 'Batch C aborted: sale base missing. Apply earlier migrations first.';
  end if;
  select pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)
    into fn_def;
  if fn_def like '%Batch C owner wholesale%' then
    return;
  end if;
  if position('wholesale_allowed := terminal_role = ''manager''' in fn_def) = 0 then
    raise exception 'Batch C aborted: sale base drifted (wholesale gate). Apply Batch B first.';
  end if;
  patched := replace(fn_def,
    'wholesale_allowed := terminal_role = ''manager''',
    'wholesale_allowed := terminal_role = ''manager''' || chr(10) ||
    '      -- Batch C owner wholesale: owner seller is manager-equivalent' || chr(10) ||
    '      or (auth.uid() is not null and app.can_manage_store_staff(target_store_id))');
  execute patched;
end $$;
revoke all on function public.record_offline_transaction_base(jsonb, text)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 5. Anon EXECUTE revoke sweep: the 12 owner RPCs from the 2026-12-23
--    security audit (F3). Internal auth checks already exist; this
--    removes the default-privilege door so anon cannot probe them.
-- ---------------------------------------------------------------------
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.create_product_with_opening_stock(jsonb)',
    'public.get_current_platform_client()',
    'public.get_wallet_reconciliation(uuid, uuid, date)',
    'public.list_store_branches(uuid)',
    'public.list_store_payment_accounts(uuid, uuid)',
    'public.receive_stock_with_cost(uuid, uuid, uuid, numeric, numeric, text, text, uuid)',
    'public.receive_stock_with_supplier(uuid, uuid, uuid, numeric, numeric, text, text, uuid, uuid)',
    'public.record_inventory_movement(jsonb)',
    'public.record_store_operating_expense(uuid, uuid, date, text, text, numeric, text, uuid, text, text)',
    'public.retire_store_payment_account(uuid, uuid)',
    'public.retire_store_supplier(uuid, uuid)',
    'public.transfer_branch_inventory(uuid, uuid, uuid, uuid, numeric, text, uuid)'
  ] loop
    if to_regprocedure(fn) is null then
      raise exception 'Batch C aborted: expected owner RPC missing: %', fn;
    end if;
    execute format('revoke execute on function %s from anon, public', fn);
    execute format('grant execute on function %s to authenticated', fn);
  end loop;
end $$;
