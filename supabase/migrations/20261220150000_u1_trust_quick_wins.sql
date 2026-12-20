-- U1 Trust & quick wins (audit 2026-12-20).
--
-- 1. get_unified_expense_totals: one expense deduction for Reports net
--    profit and Finances P&L (accrual + legacy - other income), readable
--    with the reports module even when expense_management is off, so
--    historical accrual/legacy rows can never become invisible.
-- 2. Product retire/restore: products.is_active already filters every
--    catalog; these RPCs give the owner a retire UI + retired list.
-- 3. Cash-in drawer events: manager adds float/change mid-shift; expected
--    cash includes active cash-ins.
-- 4. update_platform_client_modules: atomic super-admin module update
--    (platform_clients + store_modules in one transaction).
--
-- Frontend is tolerant pre-migration: unified totals fall back to the
-- Finances P&L RPC, retire/cash-in surface a clear error, module update
-- falls back to the old sequence with rollback.
-- Idempotent: safe to re-run.

-- ------------------------------------------------- unified expense totals
create or replace function public.get_unified_expense_totals(
  target_store_id uuid,
  start_date date,
  end_date date,
  target_branch_id uuid default null
)
returns table (
  legacy_operating numeric,
  accrual_operating numeric,
  accrual_other numeric,
  other_income numeric,
  deduction numeric
)
language plpgsql
security definer
set search_path = public
as $$
declare
  legacy_value numeric := 0;
  operating_value numeric := 0;
  other_value numeric := 0;
  income_value numeric := 0;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not (app.store_has_module(target_store_id, 'reports')
      or app.store_has_module(target_store_id, 'profit_loss_reports')
      or app.store_has_module(target_store_id, 'expense_management')) then
    raise exception 'Owner access to expense totals is required';
  end if;
  if start_date is null or end_date is null or start_date > end_date then
    raise exception 'Expense date range is invalid';
  end if;
  if target_branch_id is not null and not exists (
    select 1 from public.branches branch
    where branch.id = target_branch_id and branch.store_id = target_store_id
  ) then
    raise exception 'Report branch does not belong to this shop';
  end if;

  -- Branch scope matches get_financial_profit_loss: a branch report counts
  -- that branch's expenses only (shop-wide accrual stays unallocated);
  -- a null branch counts everything including shop-wide.
  select coalesce(sum(expense.amount) filter (where category.category_type = 'operating_expense'), 0),
    coalesce(sum(expense.amount) filter (where category.category_type = 'other_expense'), 0),
    coalesce(sum(expense.amount) filter (where category.category_type = 'other_income'), 0)
  into operating_value, other_value, income_value
  from public.expenses expense
  join public.expense_categories category on category.id = expense.category_id
  where expense.store_id = target_store_id
    and expense.payment_status <> 'voided'
    and expense.incurred_on between start_date and end_date
    and (target_branch_id is null or expense.branch_id = target_branch_id);

  select coalesce(sum(expense.amount), 0) into legacy_value
  from public.operating_expenses expense
  where expense.store_id = target_store_id
    and expense.status = 'active'
    and expense.expense_date between start_date and end_date
    and (target_branch_id is null or expense.branch_id = target_branch_id);

  return query select legacy_value, operating_value, other_value, income_value,
    legacy_value + operating_value + other_value - income_value;
end;
$$;

revoke all on function public.get_unified_expense_totals(uuid, date, date, uuid) from public, anon;
grant execute on function public.get_unified_expense_totals(uuid, date, date, uuid) to authenticated;

-- ------------------------------------------------------- product retire
create or replace function public.set_product_active(
  target_store_id uuid,
  target_product_id uuid,
  product_is_active boolean
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  updated_id uuid;
begin
  if target_store_id is null or target_product_id is null or product_is_active is null
    or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Owner access is required to retire or restore a product';
  end if;
  update public.products product_row
  set is_active = product_is_active, updated_at = now()
  where product_row.id = target_product_id and product_row.store_id = target_store_id
  returning product_row.id into updated_id;
  if updated_id is null then
    raise exception 'Product was not found in this shop';
  end if;
  return product_is_active;
end;
$$;

create or replace function public.list_retired_products(
  target_store_id uuid,
  target_branch_id uuid default null
)
returns table (
  id uuid, store_id uuid, branch_id uuid, counter_id uuid, name text,
  name_mm text, sku text, barcode text, qr_code text, price numeric,
  cost numeric, stock numeric, low_stock_threshold numeric,
  tracking_modes text[], custom_fields jsonb, is_active boolean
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
    product_row.tracking_modes, product_row.custom_fields, product_row.is_active
  from public.products product_row
  left join public.branch_inventory inventory
    on inventory.branch_id = resolved_branch_id
    and inventory.product_id = product_row.id
  where product_row.store_id = target_store_id
    and product_row.is_active = false
  order by product_row.updated_at desc, product_row.id desc;
end;
$$;

revoke all on function public.set_product_active(uuid, uuid, boolean) from public, anon;
revoke all on function public.list_retired_products(uuid, uuid) from public, anon;
grant execute on function public.set_product_active(uuid, uuid, boolean) to authenticated;
grant execute on function public.list_retired_products(uuid, uuid) to authenticated;

-- ------------------------------------------------------------- cash in
create table if not exists public.cash_drawer_events (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid references public.branches(id) on delete restrict,
  cash_shift_id uuid not null references public.cash_shifts(id) on delete restrict,
  member_id uuid references public.store_members(id) on delete set null,
  event_type text not null check (event_type in ('cash_in')),
  amount numeric(14, 2) not null check (amount > 0),
  description text not null check (length(btrim(description)) between 1 and 240),
  reference text check (reference is null or length(reference) <= 180),
  note text check (note is null or length(note) <= 500),
  status text not null default 'active' check (status in ('active', 'voided')),
  created_at timestamptz not null default now()
);
create index if not exists idx_cash_drawer_events_shift
  on public.cash_drawer_events (cash_shift_id, status, created_at desc);
alter table public.cash_drawer_events enable row level security;
-- No direct policies: access is RPC-only (manager terminal token / owner).

create or replace function public.record_terminal_cash_in(
  target_store_id uuid,
  terminal_token text,
  cash_in_amount numeric,
  cash_in_description text,
  cash_in_reference text default null,
  cash_in_note text default null
)
returns table (
  event_id uuid,
  expected_cash numeric
)
language plpgsql
security definer
set search_path = public
as $$
declare
  manager_identity record;
  active_shift public.cash_shifts%rowtype;
  normalized_description text := btrim(coalesce(cash_in_description, ''));
  normalized_reference text := nullif(btrim(coalesce(cash_in_reference, '')), '');
  normalized_note text := nullif(btrim(coalesce(cash_in_note, '')), '');
  saved_event_id uuid;
begin
  if target_store_id is null then
    raise exception 'Shop is required';
  end if;
  if length(normalized_description) < 1 or length(normalized_description) > 240 then
    raise exception 'Cash-in reason must be between 1 and 240 characters';
  end if;
  if cash_in_amount is null or cash_in_amount <= 0 or cash_in_amount > 999999999999.99 then
    raise exception 'Cash-in amount must be greater than zero and within the supported range';
  end if;
  if normalized_reference is not null and length(normalized_reference) > 180 then
    raise exception 'Cash-in reference must be 180 characters or fewer';
  end if;
  if normalized_note is not null and length(normalized_note) > 500 then
    raise exception 'Cash-in note must be 500 characters or fewer';
  end if;

  select * into manager_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);
  if manager_identity.member_role is distinct from 'manager' then
    raise exception 'A manager PIN and open manager cash shift are required for cash in';
  end if;

  select shift_row.* into active_shift
  from public.cash_shifts shift_row
  where shift_row.store_id = target_store_id
    and shift_row.branch_id = manager_identity.branch_id
    and shift_row.device_id = manager_identity.device_id
    and shift_row.member_id = manager_identity.member_id
    and shift_row.status = 'open'
  limit 1
  for update;
  if active_shift.id is null then
    raise exception 'A manager PIN and open manager cash shift are required for cash in';
  end if;

  insert into public.cash_drawer_events (
    store_id, branch_id, cash_shift_id, member_id, event_type,
    amount, description, reference, note
  ) values (
    target_store_id, manager_identity.branch_id, active_shift.id,
    manager_identity.member_id, 'cash_in', round(cash_in_amount, 2),
    normalized_description, normalized_reference, normalized_note
  )
  returning id into saved_event_id;

  return query select saved_event_id,
    round(coalesce(app.cash_shift_expected_cash(active_shift.id), active_shift.opening_float), 2);
end;
$$;

create or replace function public.list_terminal_cash_ins(
  target_store_id uuid,
  terminal_token text
)
returns table (
  id uuid,
  amount numeric,
  description text,
  reference text,
  note text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  manager_identity record;
  active_shift_id uuid;
begin
  select * into manager_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);
  if manager_identity.member_role is distinct from 'manager' then
    raise exception 'A manager PIN and open manager cash shift are required for cash in';
  end if;
  select shift_row.id into active_shift_id
  from public.cash_shifts shift_row
  where shift_row.store_id = target_store_id
    and shift_row.branch_id = manager_identity.branch_id
    and shift_row.device_id = manager_identity.device_id
    and shift_row.member_id = manager_identity.member_id
    and shift_row.status = 'open'
  limit 1;
  if active_shift_id is null then
    return;
  end if;
  return query
  select event_row.id, event_row.amount, event_row.description,
    event_row.reference, event_row.note, event_row.created_at
  from public.cash_drawer_events event_row
  where event_row.cash_shift_id = active_shift_id
    and event_row.event_type = 'cash_in'
    and event_row.status = 'active'
  order by event_row.created_at desc;
end;
$$;

-- Expected cash = float + cash sales - drawer payouts + cash-ins.
-- Body copied from 20261008000000 with the cash-in term added.
create or replace function app.cash_shift_expected_cash(target_shift_id uuid)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select
    shift_row.opening_float
    + coalesce((
      select sum(payment_row.amount) filter (where payment_row.method = 'cash')
      from public.transactions transaction_row
      join public.payments payment_row
        on payment_row.transaction_id = transaction_row.id
        and payment_row.status = 'completed'
      where transaction_row.cash_shift_id = shift_row.id
        and transaction_row.status = 'completed'
    ), 0)
    - coalesce((
      select sum(expense.amount)
      from public.operating_expenses expense
      where expense.cash_shift_id = shift_row.id
        and expense.status = 'active'
        and expense.payment_method = 'cash'
    ), 0)
    + coalesce((
      select sum(event_row.amount)
      from public.cash_drawer_events event_row
      where event_row.cash_shift_id = shift_row.id
        and event_row.event_type = 'cash_in'
        and event_row.status = 'active'
    ), 0)
  from public.cash_shifts shift_row
  where shift_row.id = target_shift_id;
$$;

revoke all on function app.cash_shift_expected_cash(uuid) from public, anon, authenticated;
revoke all on function public.record_terminal_cash_in(uuid, text, numeric, text, text, text) from public;
revoke all on function public.list_terminal_cash_ins(uuid, text) from public;
grant execute on function public.record_terminal_cash_in(uuid, text, numeric, text, text, text) to anon, authenticated;
grant execute on function public.list_terminal_cash_ins(uuid, text) to anon, authenticated;

-- ------------------------------------------- atomic super-admin modules
create or replace function public.update_platform_client_modules(
  target_client_id uuid,
  module_keys text[]
)
returns text[]
language plpgsql
security definer
set search_path = public
as $$
declare
  client_row public.platform_clients%rowtype;
  supported text[] := array[
    'manual_sales', 'camera_scan', 'hardware_scan', 'counters', 'customers',
    'reports', 'multi_branch', 'browser_print', 'escpos_print',
    'expense_management', 'profit_loss_reports', 'open_orders',
    'business_calculator', 'business_targets'
  ];
  cleaned text[];
begin
  if not app.is_platform_admin() then
    raise exception 'Platform admin access is required';
  end if;
  if target_client_id is null then
    raise exception 'Client is required';
  end if;
  select array_agg(distinct module_key order by module_key) into cleaned
  from unnest(coalesce(module_keys, array[]::text[])) as module_key
  where module_key = any (supported);
  if cleaned is null or cardinality(cleaned) = 0 then
    raise exception 'At least one supported module is required';
  end if;

  select * into client_row
  from public.platform_clients client
  where client.id = target_client_id
  for update;
  if client_row.id is null then
    raise exception 'Client was not found';
  end if;
  if client_row.store_id is null then
    raise exception 'Client has no provisioned shop yet';
  end if;

  -- One transaction: a failure anywhere rolls back every step, so a shop
  -- can never be left with zero modules by a half-finished update.
  update public.platform_clients
  set modules = cleaned, updated_at = now()
  where id = target_client_id;

  delete from public.store_modules where store_id = client_row.store_id;
  insert into public.store_modules (store_id, module_key, is_enabled)
  select client_row.store_id, module_key, true
  from unnest(cleaned) as module_key;

  return cleaned;
end;
$$;

revoke all on function public.update_platform_client_modules(uuid, text[]) from public, anon;
grant execute on function public.update_platform_client_modules(uuid, text[]) to authenticated;
