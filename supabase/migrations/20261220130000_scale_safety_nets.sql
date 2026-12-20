-- Batch S4 — Scale & safety nets (audit 2026-12-20 §§5, 9, 10, 11, 12).
--
-- 1. Hot indexes (transaction_items(transaction_id) was missing).
-- 2. Catalog RPCs get a stable (created_at, id) order so client .range()
--    paging past PostgREST's 1,000-row cap cannot dup/skip rows.
-- 3. count_open_orders: held-order badge without downloading all items.
-- 4. Sign/stock constraints added NOT VALID, then VALIDATE is attempted
--    per constraint: if legacy rows violate, the constraint still guards
--    new writes and a NOTICE names it for cleanup + manual VALIDATE.
--    Run supabase/tests/scale_safety_preflight.sql first to see counts.
-- 5. Variant derived price (price + price_delta) must stay >= 0.
-- 6. Weak-PIN blocklist enforced server-side (staff profile wrapper +
--    platform provisioning trigger). Existing weak PINs keep working;
--    only setting a new weak PIN is rejected.
-- 7. PIN lockout visibility (device-token status RPC) + owner unlock;
--    list_cashier_terminal_devices now returns lock state.
--
-- Frontend is tolerant pre-migration: badge falls back to full list,
-- lock-status/unlock degrade to the old generic error / waiting.

-- ---------------------------------------------------------------- indexes
create index if not exists idx_transaction_items_transaction
  on public.transaction_items (transaction_id);
create index if not exists idx_transaction_items_store_product
  on public.transaction_items (store_id, product_id);
create index if not exists idx_payments_transaction
  on public.payments (transaction_id);
create index if not exists idx_product_variants_product
  on public.product_variants (product_id);
create index if not exists idx_inventory_movements_product_created
  on public.inventory_movements (product_id, created_at desc);
create index if not exists idx_products_store_active_created
  on public.products (store_id, created_at desc, id desc) where is_active = true;

-- ------------------------------------------------- catalog stable ordering
-- Bodies copied from 20261003000000 (owner) and 20261006000000 (terminal);
-- only the ORDER BY gains the id tiebreak for range paging.
create or replace function public.get_owner_catalog(
  target_store_id uuid,
  target_branch_id uuid
)
returns table (
  id uuid, store_id uuid, branch_id uuid, counter_id uuid, name text,
  name_mm text, sku text, barcode text, qr_code text, price numeric,
  cost numeric, stock numeric, low_stock_threshold numeric,
  tracking_modes text[], custom_fields jsonb
)
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_branch_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Catalog access denied';
  end if;
  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);
  return query
  select
    product_row.id, product_row.store_id, resolved_branch_id,
    product_row.counter_id, product_row.name, product_row.name_mm,
    product_row.sku, product_row.barcode, product_row.qr_code,
    product_row.price, product_row.cost,
    coalesce(inventory.quantity, 0), product_row.low_stock_threshold,
    product_row.tracking_modes, product_row.custom_fields
  from public.products product_row
  left join public.branch_inventory inventory
    on inventory.branch_id = resolved_branch_id
    and inventory.product_id = product_row.id
  where product_row.store_id = target_store_id
    and product_row.is_active = true
  order by product_row.created_at desc, product_row.id desc;
end;
$$;

create or replace function public.get_terminal_catalog(
  target_store_id uuid,
  terminal_token text
)
returns table (
  id uuid, store_id uuid, branch_id uuid, counter_id uuid, name text,
  name_mm text, sku text, barcode text, qr_code text, price numeric,
  cost numeric, stock numeric, low_stock_threshold numeric,
  tracking_modes text[], custom_fields jsonb
)
language plpgsql
security definer
set search_path = public
as $$
declare
  terminal_identity record;
begin
  select * into terminal_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);
  if terminal_identity.device_id is null then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;
  return query
  select
    product_row.id, product_row.store_id, terminal_identity.branch_id,
    product_row.counter_id, product_row.name, product_row.name_mm,
    product_row.sku, product_row.barcode, product_row.qr_code,
    product_row.price, 0::numeric,
    coalesce(inventory.quantity, 0), product_row.low_stock_threshold,
    product_row.tracking_modes,
    jsonb_strip_nulls(jsonb_build_object(
      'category', product_row.custom_fields ->> 'category',
      'color', product_row.custom_fields ->> 'color',
      'unitLabel', product_row.custom_fields ->> 'unitLabel',
      'shelfCode', product_row.custom_fields ->> 'shelfCode'
    ))
  from public.products product_row
  left join public.branch_inventory inventory
    on inventory.branch_id = terminal_identity.branch_id
    and inventory.product_id = product_row.id
  where product_row.store_id = target_store_id
    and product_row.is_active = true
  order by product_row.created_at desc, product_row.id desc;
end;
$$;

revoke all on function public.get_owner_catalog(uuid, uuid) from public;
revoke all on function public.get_terminal_catalog(uuid, text) from public;
grant execute on function public.get_owner_catalog(uuid, uuid) to authenticated;
grant execute on function public.get_terminal_catalog(uuid, text) to anon, authenticated;

-- ------------------------------------------------------- held badge count
-- Same authorization shape as list_open_orders (20261212000000): owner
-- session, or a registered terminal pinned to its own branch.
create or replace function public.count_open_orders(
  target_store_id uuid,
  target_branch_id uuid default null,
  terminal_token text default null
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  terminal_identity record;
  resolved_branch_id uuid;
  owner_access boolean := false;
  held_count integer;
begin
  if target_store_id is null or not app.store_has_module(target_store_id, 'open_orders') then
    raise exception 'Open orders are not enabled for this shop';
  end if;
  if auth.uid() is not null and app.can_manage_store_staff(target_store_id) then
    owner_access := true;
    if target_branch_id is not null and not exists (
      select 1 from public.branches branch
      where branch.id = target_branch_id and branch.store_id = target_store_id
    ) then
      raise exception 'Order branch does not belong to this shop';
    end if;
    resolved_branch_id := target_branch_id;
  else
    select * into terminal_identity
    from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null then
      raise exception 'A registered shop terminal is required';
    end if;
    resolved_branch_id := terminal_identity.branch_id;
    if target_branch_id is not null and target_branch_id <> resolved_branch_id then
      raise exception 'This terminal cannot access another branch';
    end if;
  end if;

  select count(*)::integer into held_count
  from public.open_orders order_row
  where order_row.store_id = target_store_id
    and order_row.status in ('open', 'held', 'preparing', 'ready')
    and (resolved_branch_id is null or order_row.branch_id = resolved_branch_id);
  return held_count;
end;
$$;

revoke all on function public.count_open_orders(uuid, uuid, text) from public;
grant execute on function public.count_open_orders(uuid, uuid, text) to anon, authenticated;

-- ------------------------------------------------------------- constraints
-- LEGACY NEGATIVE-MONEY ROWS (live, 2026-12-20): transactions_money_nonnegative,
-- transaction_items_money_nonnegative and payments_amount_nonnegative stayed
-- NOT VALID on production because one legacy return chain has negative money
-- values. NOT VALID still guards all NEW writes; only the pre-existing rows are
-- exempt. Do NOT delete that data blindly. Cleanup path: identify violating
-- rows (queries in docs/legacy-negative-money-constraints.md), decide with the
-- owner whether they are test data or a real return to re-book as a positive
-- return, correct them in a reviewed migration, then run:
--   alter table public.transactions validate constraint transactions_money_nonnegative;
--   alter table public.transaction_items validate constraint transaction_items_money_nonnegative;
--   alter table public.payments validate constraint payments_amount_nonnegative;
-- NOT VALID first (guards new writes immediately, no table scan lock),
-- then attempt VALIDATE; failures are NOTICEs, not migration aborts, so
-- one dirty legacy table cannot block the rest of S4. Preflight lists
-- violating-row counts before you apply.
do $$
declare
  spec record;
begin
  for spec in
    select * from (values
      ('products', 'products_stock_nonnegative', 'stock >= 0'),
      ('products', 'products_low_stock_threshold_nonnegative', 'low_stock_threshold >= 0'),
      ('product_variants', 'product_variants_stock_nonnegative', 'stock >= 0'),
      ('stock_items', 'stock_items_quantity_nonnegative', 'quantity >= 0'),
      ('inventory_movements', 'inventory_movements_quantity_after_nonnegative', 'quantity_after >= 0'),
      ('transactions', 'transactions_money_nonnegative', 'subtotal >= 0 and discount >= 0 and tax >= 0 and total >= 0'),
      ('transaction_items', 'transaction_items_money_nonnegative', 'unit_price >= 0 and quantity > 0 and line_total >= 0'),
      ('payments', 'payments_amount_nonnegative', 'amount >= 0')
    ) as t(table_name, constraint_name, check_expr)
  loop
    if to_regclass('public.' || spec.table_name) is null then
      raise notice 'S4: table public.% missing, skipping %', spec.table_name, spec.constraint_name;
      continue;
    end if;
    if not exists (
      select 1 from pg_constraint
      where conname = spec.constraint_name
        and conrelid = ('public.' || spec.table_name)::regclass
    ) then
      execute format(
        'alter table public.%I add constraint %I check (%s) not valid',
        spec.table_name, spec.constraint_name, spec.check_expr
      );
    end if;
    begin
      execute format(
        'alter table public.%I validate constraint %I',
        spec.table_name, spec.constraint_name
      );
    exception when others then
      raise notice 'S4: constraint % on public.% left NOT VALID (legacy rows violate it): %. Clean the rows, then run: alter table public.% validate constraint %;',
        spec.constraint_name, spec.table_name, sqlerrm, spec.table_name, spec.constraint_name;
    end;
  end loop;
end;
$$;

-- ------------------------------------------- variant derived price >= 0
create or replace function app.assert_variant_derived_price()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  base_price numeric;
begin
  if tg_table_name = 'product_variants' then
    select product_row.price into base_price
    from public.products product_row
    where product_row.id = new.product_id;
    if base_price is not null and base_price + new.price_delta < 0 then
      raise exception 'Variant price would be negative: product price % plus delta %', base_price, new.price_delta;
    end if;
  else
    -- products price change must not push an existing variant below zero.
    if exists (
      select 1 from public.product_variants variant_row
      where variant_row.product_id = new.id
        and new.price + variant_row.price_delta < 0
    ) then
      raise exception 'Product price % would make a variant price negative; fix the variant price delta first', new.price;
    end if;
  end if;
  return new;
end;
$$;

revoke all on function app.assert_variant_derived_price() from public, anon, authenticated;

drop trigger if exists assert_variant_derived_price on public.product_variants;
create trigger assert_variant_derived_price
before insert or update of price_delta, product_id on public.product_variants
for each row execute function app.assert_variant_derived_price();

drop trigger if exists assert_variant_derived_price on public.products;
create trigger assert_variant_derived_price
before update of price on public.products
for each row execute function app.assert_variant_derived_price();

-- ------------------------------------------------------------- weak PINs
-- Mirror of src/lib/pinPolicy.ts — keep the two in sync.
create or replace function app.is_weak_pin(candidate text)
returns boolean
language plpgsql
immutable
as $$
declare
  value text := btrim(coalesce(candidate, ''));
  digits integer[];
  i integer;
  ascending boolean := true;
  descending boolean := true;
  alternating boolean := true;
begin
  if value !~ '^\d+$' then
    return false;
  end if;
  if value in (
    '2580', '0852', '08520', '25800', '1004', '2000', '2001', '2020',
    '2024', '2025', '2026', '6969', '1122', '2211', '123123', '112233',
    '123321', '654321', '123456', '1234567', '12345678', '87654321',
    '111111', '000000'
  ) then
    return true;
  end if;
  select array_agg(substr(value, pos, 1)::integer order by pos)
  into digits
  from generate_series(1, length(value)) pos;
  if (select bool_and(d = digits[1]) from unnest(digits) d) then
    return true;
  end if;
  for i in 2 .. array_length(digits, 1) loop
    if digits[i] <> digits[i - 1] + 1 then ascending := false; end if;
    if digits[i] <> digits[i - 1] - 1 then descending := false; end if;
  end loop;
  if ascending or descending then
    return true;
  end if;
  if array_length(digits, 1) >= 4 then
    for i in 1 .. array_length(digits, 1) loop
      if digits[i] <> digits[((i - 1) % 2) + 1] then alternating := false; end if;
    end loop;
    if alternating then
      return true;
    end if;
  end if;
  if length(value) >= 6 and length(value) % 2 = 0
     and left(value, length(value) / 2) = right(value, length(value) / 2) then
    return true;
  end if;
  return false;
end;
$$;

revoke all on function app.is_weak_pin(text) from public, anon, authenticated;

create or replace function app.assert_strong_pin(candidate text)
returns void
language plpgsql
immutable
as $$
begin
  if candidate is not null and btrim(candidate) <> '' and app.is_weak_pin(candidate) then
    raise exception 'That PIN is too easy to guess (like 1234 or 1111). Choose a less obvious PIN';
  end if;
end;
$$;

revoke all on function app.assert_strong_pin(text) from public, anon, authenticated;

-- Platform provisioning path: same trigger as 20260921000000 plus the
-- weak-PIN check. NOTE: platform_clients.cashier_pin defaults to '1234'
-- in 0001; the trigger only fires on insert/update of cashier_pin, and
-- provisioning always sets it explicitly, so a default-only insert would
-- now be rejected — that is intentional (no shop ships with 1234).
create or replace function app.hash_platform_client_cashier_pin()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.cashier_pin is not null and btrim(new.cashier_pin) <> '' then
    if length(btrim(new.cashier_pin)) < 4 then
      raise exception 'Cashier PIN must have at least four characters';
    end if;
    perform app.assert_strong_pin(new.cashier_pin);
    new.cashier_pin_hash := extensions.crypt(new.cashier_pin, extensions.gen_salt('bf', 10));
  end if;

  new.cashier_pin := null;

  if new.cashier_pin_hash is null then
    raise exception 'A cashier PIN is required when provisioning a client';
  end if;

  return new;
end;
$$;

revoke execute on function app.hash_platform_client_cashier_pin() from public;

-- Staff profile path: rename-wrapper (the pattern used by earlier
-- batches) so the live save_cashier_profile body is preserved untouched
-- underneath; the wrapper only adds the weak-PIN check.
do $$
begin
  if to_regprocedure('public.save_cashier_profile_s4_base(uuid,uuid,text,text,text,boolean,uuid[])') is null then
    if to_regprocedure('public.save_cashier_profile(uuid,uuid,text,text,text,boolean,uuid[])') is null then
      raise exception 'save_cashier_profile(uuid,uuid,text,text,text,boolean,uuid[]) not found; apply earlier migrations first';
    end if;
    alter function public.save_cashier_profile(uuid, uuid, text, text, text, boolean, uuid[])
      rename to save_cashier_profile_s4_base;
  end if;
end;
$$;

revoke all on function public.save_cashier_profile_s4_base(uuid, uuid, text, text, text, boolean, uuid[])
  from public, anon, authenticated;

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
  id uuid, store_id uuid, name text, role text, is_active boolean,
  branch_ids uuid[], branch_names text[], last_used_at timestamptz,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  perform app.assert_strong_pin(profile_pin);
  return query
  select * from public.save_cashier_profile_s4_base(
    target_store_id, profile_id, profile_name, profile_role,
    profile_pin, profile_is_active, profile_branch_ids
  );
end;
$$;

revoke all on function public.save_cashier_profile(uuid, uuid, text, text, text, boolean, uuid[]) from public;
grant execute on function public.save_cashier_profile(uuid, uuid, text, text, text, boolean, uuid[]) to authenticated;

-- ------------------------------------------- lockout visibility + unlock
-- Device-token holder may read its own lock state (it already holds the
-- device credential; this reveals nothing about PINs or staff).
create or replace function public.get_terminal_pin_lock_status(
  target_store_id uuid,
  terminal_device_token text
)
returns table (pin_locked_until timestamptz, failed_pin_attempts integer)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null
     or terminal_device_token is null
     or btrim(terminal_device_token) = '' then
    return;
  end if;
  return query
  select device_row.pin_locked_until, device_row.failed_pin_attempts
  from public.cashier_terminal_devices device_row
  where device_row.store_id = target_store_id
    and device_row.token_hash = encode(extensions.digest(terminal_device_token, 'sha256'), 'hex')
    and device_row.is_active = true
    and device_row.revoked_at is null
  limit 1;
end;
$$;

revoke all on function public.get_terminal_pin_lock_status(uuid, text) from public;
grant execute on function public.get_terminal_pin_lock_status(uuid, text) to anon, authenticated;

-- Owner device list now carries lock state (return type change, so
-- drop + recreate; body from 20261003000000 plus two columns).
drop function if exists public.list_cashier_terminal_devices(uuid);
create function public.list_cashier_terminal_devices(target_store_id uuid)
returns table (
  id uuid, store_id uuid, label text, branch_id uuid, branch_name text,
  is_active boolean, created_at timestamptz, last_used_at timestamptz,
  revoked_at timestamptz, failed_pin_attempts integer,
  pin_locked_until timestamptz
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
    device_row.id, device_row.store_id, device_row.label,
    device_row.branch_id, branch_row.name, device_row.is_active,
    device_row.created_at, device_row.last_used_at, device_row.revoked_at,
    device_row.failed_pin_attempts, device_row.pin_locked_until
  from public.cashier_terminal_devices device_row
  join public.branches branch_row on branch_row.id = device_row.branch_id
  where device_row.store_id = target_store_id
  order by device_row.is_active desc,
    coalesce(device_row.last_used_at, device_row.created_at) desc, device_row.id;
end;
$$;

revoke all on function public.list_cashier_terminal_devices(uuid) from public;
grant execute on function public.list_cashier_terminal_devices(uuid) to authenticated;

-- Owner unlock: clears the lockout so a prankster at the till cannot
-- keep every cashier locked out in 5-minute cycles.
create or replace function public.unlock_cashier_terminal_pin_lock(
  target_store_id uuid,
  target_device_id uuid
)
returns table (
  id uuid, store_id uuid, label text, branch_id uuid, branch_name text,
  is_active boolean, created_at timestamptz, last_used_at timestamptz,
  revoked_at timestamptz, failed_pin_attempts integer,
  pin_locked_until timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  unlocked_device public.cashier_terminal_devices%rowtype;
  resolved_branch_name text;
begin
  if target_store_id is null or target_device_id is null
     or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Terminal management access denied';
  end if;

  update public.cashier_terminal_devices device_row
  set failed_pin_attempts = 0, pin_locked_until = null
  where device_row.id = target_device_id
    and device_row.store_id = target_store_id
  returning device_row.* into unlocked_device;

  if unlocked_device.id is null then
    raise exception 'Terminal device was not found for this shop';
  end if;

  select branch_row.name into resolved_branch_name
  from public.branches branch_row
  where branch_row.id = unlocked_device.branch_id;

  return query
  select
    unlocked_device.id, unlocked_device.store_id, unlocked_device.label,
    unlocked_device.branch_id, resolved_branch_name, unlocked_device.is_active,
    unlocked_device.created_at, unlocked_device.last_used_at,
    unlocked_device.revoked_at, unlocked_device.failed_pin_attempts,
    unlocked_device.pin_locked_until;
end;
$$;

-- NOTE (2026-12-20 follow-up): live DB was manually revoked from anon after
-- this migration was applied (Supabase default privileges grant EXECUTE to
-- anon, so revoking from public alone is not enough). The anon revoke below
-- makes this file match live for fresh installs / CI replay.
revoke all on function public.unlock_cashier_terminal_pin_lock(uuid, uuid) from public;
revoke execute on function public.unlock_cashier_terminal_pin_lock(uuid, uuid) from anon, public;
grant execute on function public.unlock_cashier_terminal_pin_lock(uuid, uuid) to authenticated;
