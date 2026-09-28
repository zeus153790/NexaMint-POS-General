-- Branch-scoped terminals, staff access, stock, and sales.
--
-- Products stay in one shared store catalog. Physical quantity, terminal access,
-- shifts, sales, and audit movements belong to exactly one branch. Existing
-- stores are backfilled into a single "Main branch" so this upgrade is safe for
-- live shops with prior catalog or sales history.

create table if not exists public.branches (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  name text not null,
  code text,
  address text,
  phone text,
  is_active boolean not null default true,
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, id)
);

create unique index if not exists idx_branches_store_active_name
  on public.branches (store_id, lower(name))
  where is_active;

create unique index if not exists idx_branches_store_code
  on public.branches (store_id, lower(code))
  where code is not null and btrim(code) <> '';

create unique index if not exists idx_branches_one_default_per_store
  on public.branches (store_id)
  where is_default;

insert into public.branches (store_id, name, code, is_active, is_default)
select store_row.id, 'Main branch', 'MAIN', true, true
from public.stores store_row
where not exists (
  select 1
  from public.branches branch_row
  where branch_row.store_id = store_row.id
);

create or replace function app.ensure_store_default_branch()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.branches (store_id, name, code, is_active, is_default)
  select new.id, 'Main branch', 'MAIN', true, true
  where not exists (
    select 1 from public.branches branch_row where branch_row.store_id = new.id
  );
  return new;
end;
$$;

drop trigger if exists ensure_store_default_branch on public.stores;
create trigger ensure_store_default_branch
after insert on public.stores
for each row
execute function app.ensure_store_default_branch();

create or replace function app.default_store_branch(target_store_id uuid)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select branch_row.id
  from public.branches branch_row
  where branch_row.store_id = target_store_id
    and branch_row.is_active = true
  order by branch_row.is_default desc, branch_row.created_at asc
  limit 1;
$$;

create or replace function app.resolve_store_branch(
  target_store_id uuid,
  requested_branch_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_branch_id uuid := coalesce(requested_branch_id, app.default_store_branch(target_store_id));
begin
  if target_store_id is null or resolved_branch_id is null then
    raise exception 'A store branch is required';
  end if;

  if not exists (
    select 1
    from public.branches branch_row
    where branch_row.id = resolved_branch_id
      and branch_row.store_id = target_store_id
      and branch_row.is_active = true
  ) then
    raise exception 'The selected branch is not active for this shop';
  end if;

  return resolved_branch_id;
end;
$$;

create or replace function app.store_has_module(target_store_id uuid, target_module text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.store_modules module_row
    where module_row.store_id = target_store_id
      and module_row.module_key = target_module
      and module_row.is_enabled = true
  );
$$;

-- Managers deliberately do not receive owner-only configuration access. They
-- sell and process returns through terminal-bound PIN sessions instead.
create or replace function app.can_manage_store_staff(target_store_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select app.is_platform_admin()
    or (
      exists (
        select 1
        from public.stores store_row
        where store_row.id = target_store_id
          and store_row.owner_user_id = auth.uid()
      )
      or exists (
        select 1
        from public.store_members member_row
        where member_row.store_id = target_store_id
          and member_row.user_id = auth.uid()
          and member_row.is_active = true
          and member_row.role = 'owner'
      )
    )
    and exists (
      select 1
      from public.platform_clients client_row
      where client_row.store_id = target_store_id
        and client_row.is_active = true
        and (client_row.trial_ends_at is null or client_row.trial_ends_at >= now())
    );
$$;

-- Owner and platform sessions may use store-scoped configuration and reporting
-- tables directly. Cashiers and managers intentionally cannot: their only
-- server entry points are terminal-token RPCs, which enforce terminal, staff,
-- cash-shift, and branch boundaries for each operation.
create or replace function app.can_access_store(target_store_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select app.can_manage_store_staff(target_store_id)
    and exists (
      select 1
      from public.platform_clients client_row
      where client_row.store_id = target_store_id
        and client_row.is_active = true
        and (client_row.trial_ends_at is null or client_row.trial_ends_at >= now())
    );
$$;

-- Multi-branch is a licensed platform module, but every store keeps its Main
-- branch regardless of the module state.
alter table public.store_modules
  drop constraint if exists store_modules_supported_module_key;

alter table public.store_modules
  add constraint store_modules_supported_module_key
  check (module_key in (
    'manual_sales',
    'camera_scan',
    'hardware_scan',
    'counters',
    'reports',
    'browser_print',
    'escpos_print',
    'multi_branch'
  ));

alter table public.platform_clients
  drop constraint if exists platform_clients_supported_modules;

alter table public.platform_clients
  add constraint platform_clients_supported_modules
  check (
    cardinality(modules) > 0
    and modules <@ array[
      'manual_sales',
      'camera_scan',
      'hardware_scan',
      'counters',
      'reports',
      'browser_print',
      'escpos_print',
      'multi_branch'
    ]::text[]
  );

alter table public.shop_presets
  drop constraint if exists shop_presets_supported_defaults;

alter table public.shop_presets
  add constraint shop_presets_supported_defaults
  check (
    cardinality(default_modules) > 0
    and default_modules <@ array[
      'manual_sales',
      'camera_scan',
      'hardware_scan',
      'counters',
      'reports',
      'browser_print',
      'escpos_print',
      'multi_branch'
    ]::text[]
    and default_tracking_modes = array['simple']::text[]
  );

create table if not exists public.store_member_branches (
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid not null references public.branches(id) on delete cascade,
  member_id uuid not null references public.store_members(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (member_id, branch_id),
  unique (store_id, member_id, branch_id)
);

create index if not exists idx_store_member_branches_store_branch
  on public.store_member_branches (store_id, branch_id, member_id);

-- Every pre-existing cashier or manager is assigned to the migrated main branch.
insert into public.store_member_branches (store_id, branch_id, member_id)
select member_row.store_id, app.default_store_branch(member_row.store_id), member_row.id
from public.store_members member_row
where member_row.role in ('cashier', 'manager')
  and app.default_store_branch(member_row.store_id) is not null
on conflict (member_id, branch_id) do nothing;

alter table public.cashier_terminal_devices
  add column if not exists branch_id uuid;

update public.cashier_terminal_devices device_row
set branch_id = app.default_store_branch(device_row.store_id)
where device_row.branch_id is null;

alter table public.cashier_terminal_devices
  alter column branch_id set not null;

alter table public.cashier_terminal_devices
  drop constraint if exists cashier_terminal_devices_branch_id_fkey;

alter table public.cashier_terminal_devices
  add constraint cashier_terminal_devices_branch_id_fkey
  foreign key (branch_id) references public.branches(id) on delete restrict;

create index if not exists idx_cashier_terminal_devices_store_branch
  on public.cashier_terminal_devices (store_id, branch_id, is_active);

alter table public.cashier_terminal_sessions
  add column if not exists branch_id uuid;

update public.cashier_terminal_sessions session_row
set branch_id = device_row.branch_id
from public.cashier_terminal_devices device_row
where session_row.device_id = device_row.id
  and session_row.branch_id is null;

alter table public.cashier_terminal_sessions
  alter column branch_id set not null;

alter table public.cashier_terminal_sessions
  drop constraint if exists cashier_terminal_sessions_branch_id_fkey;

alter table public.cashier_terminal_sessions
  add constraint cashier_terminal_sessions_branch_id_fkey
  foreign key (branch_id) references public.branches(id) on delete restrict;

create index if not exists idx_cashier_terminal_sessions_branch_active
  on public.cashier_terminal_sessions (store_id, branch_id, expires_at)
  where revoked_at is null;

alter table public.cash_shifts
  add column if not exists branch_id uuid;

update public.cash_shifts shift_row
set branch_id = device_row.branch_id
from public.cashier_terminal_devices device_row
where shift_row.device_id = device_row.id
  and shift_row.branch_id is null;

alter table public.cash_shifts
  alter column branch_id set not null;

alter table public.cash_shifts
  drop constraint if exists cash_shifts_branch_id_fkey;

alter table public.cash_shifts
  add constraint cash_shifts_branch_id_fkey
  foreign key (branch_id) references public.branches(id) on delete restrict;

create index if not exists idx_cash_shifts_store_branch_opened
  on public.cash_shifts (store_id, branch_id, opened_at desc);

alter table public.transactions
  add column if not exists branch_id uuid;

update public.transactions transaction_row
set branch_id = coalesce(
  (
    select shift_row.branch_id
    from public.cash_shifts shift_row
    where shift_row.id = transaction_row.cash_shift_id
  ),
  app.default_store_branch(transaction_row.store_id)
)
where transaction_row.branch_id is null;

alter table public.transactions
  alter column branch_id set not null;

alter table public.transactions
  drop constraint if exists transactions_branch_id_fkey;

alter table public.transactions
  add constraint transactions_branch_id_fkey
  foreign key (branch_id) references public.branches(id) on delete restrict;

create index if not exists idx_transactions_store_branch_created
  on public.transactions (store_id, branch_id, created_at desc);

alter table public.inventory_movements
  add column if not exists branch_id uuid;

update public.inventory_movements movement_row
set branch_id = app.default_store_branch(movement_row.store_id)
where movement_row.branch_id is null;

alter table public.inventory_movements
  alter column branch_id set not null;

alter table public.inventory_movements
  drop constraint if exists inventory_movements_branch_id_fkey;

alter table public.inventory_movements
  add constraint inventory_movements_branch_id_fkey
  foreign key (branch_id) references public.branches(id) on delete restrict;

create index if not exists idx_inventory_movements_store_branch_created
  on public.inventory_movements (store_id, branch_id, created_at desc);

alter table public.stock_items
  add column if not exists branch_id uuid;

update public.stock_items stock_item_row
set branch_id = app.default_store_branch(stock_item_row.store_id)
where stock_item_row.branch_id is null;

alter table public.stock_items
  alter column branch_id set not null;

alter table public.stock_items
  drop constraint if exists stock_items_branch_id_fkey;

alter table public.stock_items
  add constraint stock_items_branch_id_fkey
  foreign key (branch_id) references public.branches(id) on delete restrict;

create table if not exists public.branch_inventory (
  branch_id uuid not null references public.branches(id) on delete cascade,
  store_id uuid not null references public.stores(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  quantity numeric(14, 3) not null default 0 check (quantity >= 0),
  updated_at timestamptz not null default now(),
  primary key (branch_id, product_id)
);

create index if not exists idx_branch_inventory_store_branch_product
  on public.branch_inventory (store_id, branch_id, product_id);

-- The old products.stock value is the aggregate quantity for the historical
-- single branch. New secondary branches begin at zero until an owner transfers
-- stock or receives it at that branch.
insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
select
  branch_row.id,
  product_row.store_id,
  product_row.id,
  case when branch_row.is_default then greatest(product_row.stock, 0) else 0 end
from public.branches branch_row
join public.products product_row on product_row.store_id = branch_row.store_id
on conflict (branch_id, product_id) do nothing;

-- Foreign keys alone cannot prove that a branch, product, and staff member all
-- belong to the same store. Keep that invariant in the database so future RPCs
-- or service-role maintenance code cannot cross tenant boundaries by mistake.
create or replace function app.assert_branch_store_integrity()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.store_id is null or new.branch_id is null then
    raise exception 'Store and branch are required';
  end if;

  if not exists (
    select 1
    from public.branches branch_row
    where branch_row.id = new.branch_id
      and branch_row.store_id = new.store_id
  ) then
    raise exception 'Branch does not belong to this shop';
  end if;

  return new;
end;
$$;

create or replace function app.assert_store_member_branch_integrity()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (
    select 1
    from public.store_members member_row
    where member_row.id = new.member_id
      and member_row.store_id = new.store_id
  ) then
    raise exception 'Staff member does not belong to this shop';
  end if;

  return new;
end;
$$;

create or replace function app.assert_branch_product_integrity()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (
    select 1
    from public.products product_row
    where product_row.id = new.product_id
      and product_row.store_id = new.store_id
  ) then
    raise exception 'Product does not belong to this shop';
  end if;

  return new;
end;
$$;

drop trigger if exists assert_store_member_branches_branch_store on public.store_member_branches;
create trigger assert_store_member_branches_branch_store
before insert or update of store_id, branch_id on public.store_member_branches
for each row
execute function app.assert_branch_store_integrity();

drop trigger if exists assert_store_member_branches_member_store on public.store_member_branches;
create trigger assert_store_member_branches_member_store
before insert or update of store_id, member_id on public.store_member_branches
for each row
execute function app.assert_store_member_branch_integrity();

drop trigger if exists assert_cashier_terminal_devices_branch_store on public.cashier_terminal_devices;
create trigger assert_cashier_terminal_devices_branch_store
before insert or update of store_id, branch_id on public.cashier_terminal_devices
for each row
execute function app.assert_branch_store_integrity();

drop trigger if exists assert_cashier_terminal_sessions_branch_store on public.cashier_terminal_sessions;
create trigger assert_cashier_terminal_sessions_branch_store
before insert or update of store_id, branch_id on public.cashier_terminal_sessions
for each row
execute function app.assert_branch_store_integrity();

drop trigger if exists assert_cash_shifts_branch_store on public.cash_shifts;
create trigger assert_cash_shifts_branch_store
before insert or update of store_id, branch_id on public.cash_shifts
for each row
execute function app.assert_branch_store_integrity();

drop trigger if exists assert_transactions_branch_store on public.transactions;
create trigger assert_transactions_branch_store
before insert or update of store_id, branch_id on public.transactions
for each row
execute function app.assert_branch_store_integrity();

drop trigger if exists assert_inventory_movements_branch_store on public.inventory_movements;
create trigger assert_inventory_movements_branch_store
before insert or update of store_id, branch_id on public.inventory_movements
for each row
execute function app.assert_branch_store_integrity();

drop trigger if exists assert_stock_items_branch_store on public.stock_items;
create trigger assert_stock_items_branch_store
before insert or update of store_id, branch_id on public.stock_items
for each row
execute function app.assert_branch_store_integrity();

drop trigger if exists assert_branch_inventory_branch_store on public.branch_inventory;
create trigger assert_branch_inventory_branch_store
before insert or update of store_id, branch_id on public.branch_inventory
for each row
execute function app.assert_branch_store_integrity();

drop trigger if exists assert_inventory_movements_product_store on public.inventory_movements;
create trigger assert_inventory_movements_product_store
before insert or update of store_id, product_id on public.inventory_movements
for each row
execute function app.assert_branch_product_integrity();

drop trigger if exists assert_stock_items_product_store on public.stock_items;
create trigger assert_stock_items_product_store
before insert or update of store_id, product_id on public.stock_items
for each row
execute function app.assert_branch_product_integrity();

drop trigger if exists assert_branch_inventory_product_store on public.branch_inventory;
create trigger assert_branch_inventory_product_store
before insert or update of store_id, product_id on public.branch_inventory
for each row
execute function app.assert_branch_product_integrity();

create or replace function app.seed_branch_inventory_for_branch()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
  select new.id, product_row.store_id, product_row.id, 0
  from public.products product_row
  where product_row.store_id = new.store_id
  on conflict (branch_id, product_id) do nothing;
  return new;
end;
$$;

drop trigger if exists seed_branch_inventory_for_branch on public.branches;
create trigger seed_branch_inventory_for_branch
after insert on public.branches
for each row
execute function app.seed_branch_inventory_for_branch();

create or replace function app.seed_branch_inventory_for_product()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
  select branch_row.id, new.store_id, new.id, 0
  from public.branches branch_row
  where branch_row.store_id = new.store_id
  on conflict (branch_id, product_id) do nothing;
  return new;
end;
$$;

drop trigger if exists seed_branch_inventory_for_product on public.products;
create trigger seed_branch_inventory_for_product
after insert on public.products
for each row
execute function app.seed_branch_inventory_for_product();

-- Product stock remains the store-wide aggregate for compatibility with the
-- existing sales and reporting routines. Before one of those routines reduces
-- that aggregate, confirm that the configured branch owns the quantity being
-- sold or adjusted. The inventory-movement trigger below performs the actual
-- branch-ledger update in the same transaction.
create or replace function app.assert_branch_product_decrease()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  configured_branch text := nullif(current_setting('app.nexamint_branch_id', true), '');
  resolved_branch_id uuid;
  branch_quantity numeric(14, 3);
  quantity_delta numeric(14, 3);
begin
  if new.stock >= old.stock or configured_branch is null then
    return new;
  end if;

  if configured_branch !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Configured branch id is invalid';
  end if;

  resolved_branch_id := app.resolve_store_branch(new.store_id, configured_branch::uuid);
  quantity_delta := old.stock - new.stock;

  select inventory.quantity
  into branch_quantity
  from public.branch_inventory inventory
  where inventory.branch_id = resolved_branch_id
    and inventory.product_id = old.id
  for update;

  if coalesce(branch_quantity, 0) < quantity_delta then
    raise exception 'Insufficient stock at this branch';
  end if;

  return new;
end;
$$;

drop trigger if exists assert_branch_product_decrease on public.products;
create trigger assert_branch_product_decrease
before update of stock on public.products
for each row
execute function app.assert_branch_product_decrease();

create or replace function app.assign_branch_inventory_movement()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  configured_branch text := nullif(current_setting('app.nexamint_branch_id', true), '');
  resolved_branch_id uuid;
  current_quantity numeric(14, 3);
  next_quantity numeric(14, 3);
begin
  resolved_branch_id := coalesce(
    new.branch_id,
    case when configured_branch is null then null else configured_branch::uuid end,
    app.default_store_branch(new.store_id)
  );
  resolved_branch_id := app.resolve_store_branch(new.store_id, resolved_branch_id);

  if not exists (
    select 1
    from public.products product_row
    where product_row.id = new.product_id
      and product_row.store_id = new.store_id
  ) then
    raise exception 'Inventory movement product does not belong to this shop';
  end if;

  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
  values (resolved_branch_id, new.store_id, new.product_id, 0)
  on conflict (branch_id, product_id) do nothing;

  select inventory.quantity
  into current_quantity
  from public.branch_inventory inventory
  where inventory.branch_id = resolved_branch_id
    and inventory.product_id = new.product_id
  for update;

  next_quantity := coalesce(current_quantity, 0) + new.quantity_change;
  if next_quantity < 0 then
    raise exception 'Insufficient stock at this branch';
  end if;

  update public.branch_inventory inventory
  set quantity = next_quantity, updated_at = now()
  where inventory.branch_id = resolved_branch_id
    and inventory.product_id = new.product_id;

  new.branch_id := resolved_branch_id;
  new.quantity_after := next_quantity;
  return new;
end;
$$;

-- PostgreSQL executes triggers of the same kind alphabetically. The trusted
-- branch must be assigned before the integrity triggers inspect the row.
drop trigger if exists assign_branch_inventory_movement on public.inventory_movements;
drop trigger if exists "00_assign_branch_inventory_movement" on public.inventory_movements;
create trigger "00_assign_branch_inventory_movement"
before insert on public.inventory_movements
for each row
execute function app.assign_branch_inventory_movement();

create or replace function app.assign_transaction_branch()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  configured_branch text := nullif(current_setting('app.nexamint_branch_id', true), '');
  shift_branch_id uuid;
  resolved_branch_id uuid;
begin
  if new.cash_shift_id is not null then
    select shift_row.branch_id
    into shift_branch_id
    from public.cash_shifts shift_row
    where shift_row.id = new.cash_shift_id
      and shift_row.store_id = new.store_id;

    if shift_branch_id is null then
      raise exception 'Cash shift does not belong to this shop';
    end if;
  end if;

  resolved_branch_id := coalesce(
    new.branch_id,
    case when configured_branch is null then null else configured_branch::uuid end,
    shift_branch_id,
    app.default_store_branch(new.store_id)
  );
  resolved_branch_id := app.resolve_store_branch(new.store_id, resolved_branch_id);

  if shift_branch_id is not null and shift_branch_id <> resolved_branch_id then
    raise exception 'Cash shift does not belong to the selected branch';
  end if;

  new.branch_id := resolved_branch_id;
  return new;
end;
$$;

drop trigger if exists assign_transaction_branch on public.transactions;
drop trigger if exists "00_assign_transaction_branch" on public.transactions;
create trigger "00_assign_transaction_branch"
before insert on public.transactions
for each row
execute function app.assign_transaction_branch();

alter table public.branches enable row level security;
alter table public.store_member_branches enable row level security;
alter table public.branch_inventory enable row level security;

revoke all on table public.branches from anon, authenticated;
revoke all on table public.store_member_branches from anon, authenticated;
revoke all on table public.branch_inventory from anon, authenticated;

create or replace function public.list_store_branches(target_store_id uuid)
returns table (
  id uuid,
  store_id uuid,
  name text,
  code text,
  address text,
  phone text,
  is_active boolean,
  is_default boolean,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Branch management access denied';
  end if;

  return query
  select
    branch_row.id,
    branch_row.store_id,
    branch_row.name,
    branch_row.code,
    branch_row.address,
    branch_row.phone,
    branch_row.is_active,
    branch_row.is_default,
    branch_row.created_at,
    branch_row.updated_at
  from public.branches branch_row
  where branch_row.store_id = target_store_id
  order by branch_row.is_active desc, branch_row.is_default desc, lower(branch_row.name), branch_row.created_at;
end;
$$;

create or replace function public.save_store_branch(
  target_store_id uuid,
  target_branch_id uuid default null,
  branch_name text default null,
  branch_code text default null,
  branch_address text default null,
  branch_phone text default null,
  branch_is_active boolean default true
)
returns table (
  id uuid,
  store_id uuid,
  name text,
  code text,
  address text,
  phone text,
  is_active boolean,
  is_default boolean,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  normalized_name text := nullif(btrim(coalesce(branch_name, '')), '');
  normalized_code text := nullif(upper(btrim(coalesce(branch_code, ''))), '');
  saved_branch public.branches%rowtype;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Branch management access denied';
  end if;

  if normalized_name is null then
    raise exception 'Branch name is required';
  end if;

  if length(normalized_name) > 100 then
    raise exception 'Branch name can be at most 100 characters';
  end if;

  if normalized_code is not null and (length(normalized_code) > 24 or normalized_code !~ '^[A-Z0-9_-]+$') then
    raise exception 'Branch code can use up to 24 letters, numbers, hyphens, or underscores';
  end if;

  perform pg_advisory_xact_lock(hashtext(target_store_id::text));

  if target_branch_id is null then
    if exists (
      select 1
      from public.branches branch_row
      where branch_row.store_id = target_store_id
    )
      and not app.store_has_module(target_store_id, 'multi_branch') then
      raise exception 'Enable the Multi-branch module before adding another branch';
    end if;

    insert into public.branches (
      store_id,
      name,
      code,
      address,
      phone,
      is_active,
      is_default
    )
    values (
      target_store_id,
      normalized_name,
      normalized_code,
      nullif(btrim(coalesce(branch_address, '')), ''),
      nullif(btrim(coalesce(branch_phone, '')), ''),
      coalesce(branch_is_active, true),
      false
    )
    returning * into saved_branch;
  else
    select branch_row.*
    into saved_branch
    from public.branches branch_row
    where branch_row.id = target_branch_id
      and branch_row.store_id = target_store_id
    for update;

    if saved_branch.id is null then
      raise exception 'Branch was not found for this shop';
    end if;

    if saved_branch.is_default and not coalesce(branch_is_active, true) then
      raise exception 'The Main branch cannot be deactivated';
    end if;

    if saved_branch.is_active and not coalesce(branch_is_active, true) then
      if exists (
        select 1
        from public.cashier_terminal_devices device_row
        where device_row.store_id = target_store_id
          and device_row.branch_id = saved_branch.id
          and device_row.is_active = true
          and device_row.revoked_at is null
      ) then
        raise exception 'Revoke or replace active terminals before deactivating this branch';
      end if;

      if exists (
        select 1
        from public.cash_shifts shift_row
        where shift_row.store_id = target_store_id
          and shift_row.branch_id = saved_branch.id
          and shift_row.status = 'open'
      ) then
        raise exception 'Close active cash shifts before deactivating this branch';
      end if;

      if exists (
        select 1
        from public.branch_inventory inventory
        where inventory.branch_id = saved_branch.id
          and inventory.quantity > 0
      ) then
        raise exception 'Transfer or adjust branch stock to zero before deactivating this branch';
      end if;
    end if;

    update public.branches branch_row
    set
      name = normalized_name,
      code = normalized_code,
      address = nullif(btrim(coalesce(branch_address, '')), ''),
      phone = nullif(btrim(coalesce(branch_phone, '')), ''),
      is_active = coalesce(branch_is_active, true),
      updated_at = now()
    where branch_row.id = saved_branch.id
    returning * into saved_branch;
  end if;

  return query
  select
    saved_branch.id,
    saved_branch.store_id,
    saved_branch.name,
    saved_branch.code,
    saved_branch.address,
    saved_branch.phone,
    saved_branch.is_active,
    saved_branch.is_default,
    saved_branch.created_at,
    saved_branch.updated_at;
end;
$$;

create or replace function public.transfer_branch_inventory(
  target_store_id uuid,
  source_branch_id uuid,
  destination_branch_id uuid,
  target_product_id uuid,
  transfer_quantity numeric,
  transfer_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  source_quantity numeric(14, 3);
  source_after numeric(14, 3);
  destination_after numeric(14, 3);
  normalized_reason text := nullif(btrim(coalesce(transfer_reason, '')), '');
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Branch inventory access denied';
  end if;

  if not app.store_has_module(target_store_id, 'multi_branch') then
    raise exception 'Enable the Multi-branch module before transferring stock';
  end if;

  if source_branch_id is null or destination_branch_id is null or target_product_id is null then
    raise exception 'Choose a product and two branches';
  end if;

  if source_branch_id = destination_branch_id then
    raise exception 'Choose two different branches';
  end if;

  if transfer_quantity is null or transfer_quantity <= 0 then
    raise exception 'Transfer quantity must be greater than zero';
  end if;

  perform app.resolve_store_branch(target_store_id, source_branch_id);
  perform app.resolve_store_branch(target_store_id, destination_branch_id);

  if not exists (
    select 1
    from public.products product_row
    where product_row.id = target_product_id
      and product_row.store_id = target_store_id
  ) then
    raise exception 'Product was not found for this shop';
  end if;

  perform pg_advisory_xact_lock(hashtext(target_store_id::text || ':' || target_product_id::text));

  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
  values (source_branch_id, target_store_id, target_product_id, 0)
  on conflict (branch_id, product_id) do nothing;

  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
  values (destination_branch_id, target_store_id, target_product_id, 0)
  on conflict (branch_id, product_id) do nothing;

  select inventory.quantity
  into source_quantity
  from public.branch_inventory inventory
  where inventory.branch_id = source_branch_id
    and inventory.product_id = target_product_id
  for update;

  if coalesce(source_quantity, 0) < transfer_quantity then
    raise exception 'Source branch does not have enough stock';
  end if;

  perform set_config('app.nexamint_branch_id', source_branch_id::text, true);
  insert into public.inventory_movements (
    store_id,
    product_id,
    movement_type,
    quantity_change,
    quantity_after,
    reason
  )
  values (
    target_store_id,
    target_product_id,
    'transfer',
    -transfer_quantity,
    0,
    coalesce(normalized_reason, 'Branch transfer out')
  )
  returning quantity_after into source_after;

  perform set_config('app.nexamint_branch_id', destination_branch_id::text, true);
  insert into public.inventory_movements (
    store_id,
    product_id,
    movement_type,
    quantity_change,
    quantity_after,
    reason
  )
  values (
    target_store_id,
    target_product_id,
    'transfer',
    transfer_quantity,
    0,
    coalesce(normalized_reason, 'Branch transfer in')
  )
  returning quantity_after into destination_after;

  return jsonb_build_object(
    'sourceBranchId', source_branch_id,
    'destinationBranchId', destination_branch_id,
    'productId', target_product_id,
    'quantity', transfer_quantity,
    'sourceQuantityAfter', source_after,
    'destinationQuantityAfter', destination_after
  );
end;
$$;

-- A terminal session is valid only when its device, PIN-backed staff profile,
-- and branch assignment all agree. This identity helper is deliberately not
-- exposed to application clients.
-- PostgreSQL cannot replace a function when its table return shape changes.
-- The old helper has the same argument list but lacks session and branch fields.
drop function if exists app.cashier_terminal_identity(uuid, text);

create or replace function app.cashier_terminal_identity(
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
  branch_name text
)
language sql
stable
security definer
set search_path = public
as $$
  select
    session_row.id,
    device_row.id,
    device_row.label,
    member_row.id,
    member_row.name,
    member_row.role,
    branch_row.id,
    branch_row.name
  from public.cashier_terminal_sessions session_row
  join public.cashier_terminal_devices device_row
    on device_row.id = session_row.device_id
  join public.store_members member_row
    on member_row.id = session_row.member_id
  join public.store_member_branches branch_access
    on branch_access.member_id = member_row.id
    and branch_access.branch_id = device_row.branch_id
    and branch_access.store_id = target_store_id
  join public.branches branch_row
    on branch_row.id = device_row.branch_id
    and branch_row.store_id = target_store_id
    and branch_row.is_active = true
  join public.platform_clients client_row
    on client_row.store_id = session_row.store_id
  where session_row.store_id = target_store_id
    and session_row.branch_id = device_row.branch_id
    and session_row.token_hash = encode(extensions.digest(coalesce(terminal_token, ''), 'sha256'), 'hex')
    and session_row.expires_at > now()
    and session_row.revoked_at is null
    and device_row.is_active = true
    and device_row.revoked_at is null
    and member_row.is_active = true
    and member_row.role in ('cashier', 'manager')
    and client_row.is_active = true
    and (client_row.trial_ends_at is null or client_row.trial_ends_at >= now())
  limit 1;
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
  select identity_row.member_id
  from app.cashier_terminal_identity(target_store_id, terminal_token) identity_row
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
  select exists (
    select 1
    from app.cashier_terminal_identity(target_store_id, terminal_token)
  );
$$;

drop function if exists public.register_cashier_terminal_device(uuid, text);
drop function if exists public.register_cashier_terminal_device(uuid, text, uuid);

create function public.register_cashier_terminal_device(
  target_store_id uuid,
  terminal_label text,
  target_branch_id uuid
)
returns table (
  device_token text,
  branch_id uuid,
  branch_name text,
  device_id uuid,
  registered_terminal_label text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  raw_token text;
  resolved_branch_id uuid;
  created_device public.cashier_terminal_devices%rowtype;
  resolved_branch_name text;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Terminal management access denied';
  end if;

  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);
  select branch_row.name into resolved_branch_name from public.branches branch_row where branch_row.id = resolved_branch_id;

  raw_token := encode(extensions.gen_random_bytes(32), 'hex');
  insert into public.cashier_terminal_devices (store_id, branch_id, label, token_hash)
  values (
    target_store_id,
    resolved_branch_id,
    left(coalesce(nullif(btrim(terminal_label), ''), 'POS terminal'), 120),
    encode(extensions.digest(raw_token, 'sha256'), 'hex')
  )
  returning * into created_device;

  return query
  select raw_token, resolved_branch_id, resolved_branch_name, created_device.id, created_device.label;
end;
$$;

drop function if exists public.verify_cashier_pin(uuid, text, text);

create function public.verify_cashier_pin(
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

drop function if exists public.get_terminal_catalog(uuid, text);

create function public.get_terminal_catalog(
  target_store_id uuid,
  terminal_token text
)
returns table (
  id uuid,
  store_id uuid,
  branch_id uuid,
  counter_id uuid,
  name text,
  name_mm text,
  sku text,
  barcode text,
  qr_code text,
  price numeric,
  cost numeric,
  stock numeric,
  low_stock_threshold numeric,
  tracking_modes text[],
  custom_fields jsonb
)
language plpgsql
security definer
set search_path = public
as $$
declare
  terminal_identity record;
begin
  select *
  into terminal_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);

  if terminal_identity.device_id is null then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;

  return query
  select
    product_row.id,
    product_row.store_id,
    terminal_identity.branch_id,
    product_row.counter_id,
    product_row.name,
    product_row.name_mm,
    product_row.sku,
    product_row.barcode,
    product_row.qr_code,
    product_row.price,
    0::numeric,
    coalesce(inventory.quantity, 0),
    product_row.low_stock_threshold,
    product_row.tracking_modes,
    jsonb_strip_nulls(jsonb_build_object(
      'category', product_row.custom_fields ->> 'category',
      'color', product_row.custom_fields ->> 'color'
    ))
  from public.products product_row
  left join public.branch_inventory inventory
    on inventory.branch_id = terminal_identity.branch_id
    and inventory.product_id = product_row.id
  where product_row.store_id = target_store_id
    and product_row.is_active = true
  order by product_row.created_at desc;
end;
$$;

create or replace function public.get_owner_catalog(
  target_store_id uuid,
  target_branch_id uuid
)
returns table (
  id uuid,
  store_id uuid,
  branch_id uuid,
  counter_id uuid,
  name text,
  name_mm text,
  sku text,
  barcode text,
  qr_code text,
  price numeric,
  cost numeric,
  stock numeric,
  low_stock_threshold numeric,
  tracking_modes text[],
  custom_fields jsonb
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
    product_row.id,
    product_row.store_id,
    resolved_branch_id,
    product_row.counter_id,
    product_row.name,
    product_row.name_mm,
    product_row.sku,
    product_row.barcode,
    product_row.qr_code,
    product_row.price,
    product_row.cost,
    coalesce(inventory.quantity, 0),
    product_row.low_stock_threshold,
    product_row.tracking_modes,
    product_row.custom_fields
  from public.products product_row
  left join public.branch_inventory inventory
    on inventory.branch_id = resolved_branch_id
    and inventory.product_id = product_row.id
  where product_row.store_id = target_store_id
    and product_row.is_active = true
  order by product_row.created_at desc;
end;
$$;

drop function if exists public.list_cashier_profiles(uuid);

create function public.list_cashier_profiles(target_store_id uuid)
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
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Staff management access denied';
  end if;

  return query
  select
    member_row.id,
    member_row.store_id,
    member_row.name,
    member_row.role,
    member_row.is_active,
    coalesce(array_agg(branch_row.id order by branch_row.is_default desc, lower(branch_row.name)) filter (where branch_row.id is not null), array[]::uuid[]),
    coalesce(array_agg(branch_row.name order by branch_row.is_default desc, lower(branch_row.name)) filter (where branch_row.id is not null), array[]::text[]),
    member_row.last_used_at,
    member_row.created_at
  from public.store_members member_row
  left join public.store_member_branches branch_access
    on branch_access.member_id = member_row.id
  left join public.branches branch_row
    on branch_row.id = branch_access.branch_id
  where member_row.store_id = target_store_id
    and member_row.role in ('cashier', 'manager')
  group by member_row.id
  order by member_row.is_active desc, lower(member_row.name), member_row.created_at;
end;
$$;

drop function if exists public.save_cashier_profile(uuid, uuid, text, text, text, boolean);
drop function if exists public.save_cashier_profile(uuid, uuid, text, text, text, boolean, uuid[]);

create function public.save_cashier_profile(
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

create or replace function app.create_default_cashier_profile()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  created_member_id uuid;
  default_branch_id uuid;
begin
  if new.store_id is not null and new.cashier_pin_hash is not null then
    insert into public.store_members (store_id, user_id, name, role, pin_code_hash, is_active)
    select new.store_id, null, 'Cashier 01', 'cashier', new.cashier_pin_hash, true
    where not exists (
      select 1
      from public.store_members member_row
      where member_row.store_id = new.store_id
        and member_row.role in ('cashier', 'manager')
        and member_row.pin_code_hash is not null
    )
    returning id into created_member_id;

    default_branch_id := app.default_store_branch(new.store_id);
    if created_member_id is not null and default_branch_id is not null then
      insert into public.store_member_branches (store_id, branch_id, member_id)
      values (new.store_id, default_branch_id, created_member_id)
      on conflict (member_id, branch_id) do nothing;
    end if;
  end if;
  return new;
end;
$$;

drop function if exists public.list_cashier_terminal_devices(uuid);

create function public.list_cashier_terminal_devices(target_store_id uuid)
returns table (
  id uuid,
  store_id uuid,
  label text,
  branch_id uuid,
  branch_name text,
  is_active boolean,
  created_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz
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
    device_row.id,
    device_row.store_id,
    device_row.label,
    device_row.branch_id,
    branch_row.name,
    device_row.is_active,
    device_row.created_at,
    device_row.last_used_at,
    device_row.revoked_at
  from public.cashier_terminal_devices device_row
  join public.branches branch_row on branch_row.id = device_row.branch_id
  where device_row.store_id = target_store_id
  order by device_row.is_active desc, coalesce(device_row.last_used_at, device_row.created_at) desc, device_row.id;
end;
$$;

drop function if exists public.revoke_cashier_terminal_device(uuid, uuid);

create function public.revoke_cashier_terminal_device(
  target_store_id uuid,
  target_device_id uuid
)
returns table (
  id uuid,
  store_id uuid,
  label text,
  branch_id uuid,
  branch_name text,
  is_active boolean,
  created_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  revoked_device public.cashier_terminal_devices%rowtype;
  resolved_branch_name text;
begin
  if target_store_id is null or target_device_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Terminal management access denied';
  end if;

  select device_row.*
  into revoked_device
  from public.cashier_terminal_devices device_row
  where device_row.id = target_device_id
    and device_row.store_id = target_store_id
  for update;

  if revoked_device.id is null then
    raise exception 'Terminal device was not found for this shop';
  end if;

  if exists (
    select 1
    from public.cash_shifts shift_row
    where shift_row.device_id = revoked_device.id
      and shift_row.status = 'open'
  ) then
    raise exception 'Close the active cash shift before revoking this terminal';
  end if;

  update public.cashier_terminal_devices
  set is_active = false, revoked_at = now()
  where id = revoked_device.id
  returning * into revoked_device;

  update public.cashier_terminal_sessions session_row
  set revoked_at = now()
  where session_row.device_id = revoked_device.id
    and session_row.revoked_at is null;

  select branch_row.name into resolved_branch_name from public.branches branch_row where branch_row.id = revoked_device.branch_id;

  return query
  select
    revoked_device.id,
    revoked_device.store_id,
    revoked_device.label,
    revoked_device.branch_id,
    resolved_branch_name,
    revoked_device.is_active,
    revoked_device.created_at,
    revoked_device.last_used_at,
    revoked_device.revoked_at;
end;
$$;

-- Cash-shift RPCs gain branch fields in their returned rows. PostgreSQL
-- requires a drop before recreating a function with a changed table shape.
drop function if exists public.get_active_cash_shift(uuid, text);
drop function if exists public.open_cash_shift(uuid, text, numeric, text);
drop function if exists public.close_cash_shift(uuid, uuid, text, numeric, text);

create or replace function public.get_active_cash_shift(
  target_store_id uuid,
  terminal_token text
)
returns table (
  id uuid,
  store_id uuid,
  branch_id uuid,
  branch_name text,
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
  terminal_identity record;
begin
  select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
  if terminal_identity.device_id is null then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;

  return query
  select
    shift_row.id,
    shift_row.store_id,
    shift_row.branch_id,
    terminal_identity.branch_name,
    shift_row.member_id,
    terminal_identity.member_name,
    shift_row.opened_at,
    shift_row.opening_float,
    app.cash_shift_expected_cash(shift_row.id),
    shift_row.note
  from public.cash_shifts shift_row
  where shift_row.store_id = target_store_id
    and shift_row.branch_id = terminal_identity.branch_id
    and shift_row.device_id = terminal_identity.device_id
    and shift_row.member_id = terminal_identity.member_id
    and shift_row.status = 'open'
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
  branch_id uuid,
  branch_name text,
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
  terminal_identity record;
  created_shift public.cash_shifts%rowtype;
begin
  if coalesce(opening_float_value, 0) < 0 then
    raise exception 'Opening float cannot be negative';
  end if;

  select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
  if terminal_identity.device_id is null then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;

  if exists (
    select 1
    from public.cash_shifts shift_row
    where shift_row.store_id = target_store_id
      and shift_row.device_id = terminal_identity.device_id
      and shift_row.status = 'open'
  ) then
    raise exception 'This terminal already has an open cash shift';
  end if;

  insert into public.cash_shifts (
    store_id,
    branch_id,
    device_id,
    member_id,
    opening_float,
    note
  )
  values (
    target_store_id,
    terminal_identity.branch_id,
    terminal_identity.device_id,
    terminal_identity.member_id,
    round(coalesce(opening_float_value, 0), 2),
    nullif(btrim(coalesce(opening_note, '')), '')
  )
  returning * into created_shift;

  return query
  select
    created_shift.id,
    created_shift.store_id,
    created_shift.branch_id,
    terminal_identity.branch_name,
    created_shift.member_id,
    terminal_identity.member_name,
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
  branch_id uuid,
  branch_name text,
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
  terminal_identity record;
  closing_shift public.cash_shifts%rowtype;
  expected_value numeric;
begin
  if counted_cash_value is null or counted_cash_value < 0 then
    raise exception 'Counted cash must be zero or greater';
  end if;

  select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
  if terminal_identity.device_id is null then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;

  select shift_row.*
  into closing_shift
  from public.cash_shifts shift_row
  where shift_row.id = target_shift_id
    and shift_row.store_id = target_store_id
    and shift_row.branch_id = terminal_identity.branch_id
    and shift_row.device_id = terminal_identity.device_id
    and shift_row.member_id = terminal_identity.member_id
    and shift_row.status = 'open'
  limit 1
  for update;

  if closing_shift.id is null then
    raise exception 'Open cash shift was not found for this cashier and branch';
  end if;

  expected_value := round(coalesce(app.cash_shift_expected_cash(closing_shift.id), closing_shift.opening_float), 2);

  update public.cash_shifts shift_row
  set
    expected_cash = expected_value,
    counted_cash = round(counted_cash_value, 2),
    variance = round(counted_cash_value, 2) - expected_value,
    note = coalesce(nullif(btrim(coalesce(close_note, '')), ''), shift_row.note),
    status = 'closed',
    closed_at = now()
  where shift_row.id = closing_shift.id
  returning * into closing_shift;

  return query
  select
    closing_shift.id,
    closing_shift.store_id,
    closing_shift.branch_id,
    terminal_identity.branch_name,
    closing_shift.member_id,
    terminal_identity.member_name,
    closing_shift.opened_at,
    closing_shift.opening_float,
    closing_shift.expected_cash,
    closing_shift.counted_cash,
    closing_shift.variance,
    closing_shift.note,
    closing_shift.closed_at;
end;
$$;

create or replace function app.manager_terminal_shift(
  target_store_id uuid,
  terminal_token text
)
returns table (
  device_id uuid,
  member_id uuid,
  member_name text,
  shift_id uuid
)
language sql
stable
security definer
set search_path = public
as $$
  select
    identity_row.device_id,
    identity_row.member_id,
    identity_row.member_name,
    shift_row.id
  from app.cashier_terminal_identity(target_store_id, terminal_token) identity_row
  join public.cash_shifts shift_row
    on shift_row.store_id = target_store_id
    and shift_row.branch_id = identity_row.branch_id
    and shift_row.device_id = identity_row.device_id
    and shift_row.member_id = identity_row.member_id
    and shift_row.status = 'open'
  where identity_row.member_role = 'manager'
  limit 1;
$$;

-- These wrappers establish the branch in a transaction-local setting before
-- trusted legacy routines insert sale or stock records. Their existing price,
-- tax, idempotency, and payment validation remains intact.
do $$
begin
  if to_regprocedure('public.record_inventory_movement_branch_unscoped(jsonb)') is null
    and to_regprocedure('public.record_inventory_movement(jsonb)') is not null then
    alter function public.record_inventory_movement(jsonb)
      rename to record_inventory_movement_branch_unscoped;
  end if;

  if to_regprocedure('public.create_product_with_opening_stock_branch_unscoped(jsonb)') is null
    and to_regprocedure('public.create_product_with_opening_stock(jsonb)') is not null then
    alter function public.create_product_with_opening_stock(jsonb)
      rename to create_product_with_opening_stock_branch_unscoped;
  end if;

  if to_regprocedure('public.update_product_catalog_owner_only(jsonb)') is null
    and to_regprocedure('public.update_product_catalog(jsonb)') is not null then
    alter function public.update_product_catalog(jsonb)
      rename to update_product_catalog_owner_only;
  end if;

  if to_regprocedure('public.record_offline_transaction_branch_unscoped(jsonb,text)') is null
    and to_regprocedure('public.record_offline_transaction(jsonb,text)') is not null then
    alter function public.record_offline_transaction(jsonb, text)
      rename to record_offline_transaction_branch_unscoped;
  end if;

  if to_regprocedure('public.get_returnable_transaction_branch_unscoped(uuid,text,text)') is null
    and to_regprocedure('public.get_returnable_transaction(uuid,text,text)') is not null then
    alter function public.get_returnable_transaction(uuid, text, text)
      rename to get_returnable_transaction_branch_unscoped;
  end if;

  if to_regprocedure('public.process_pos_return_branch_unscoped(uuid,uuid,jsonb,text,text,text)') is null
    and to_regprocedure('public.process_pos_return(uuid,uuid,jsonb,text,text,text)') is not null then
    alter function public.process_pos_return(uuid, uuid, jsonb, text, text, text)
      rename to process_pos_return_branch_unscoped;
  end if;
end;
$$;

create or replace function app.branch_from_payload(target_store_id uuid, payload jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  requested_branch_id uuid;
  raw_branch_id text := nullif(payload ->> 'branchId', '');
begin
  if raw_branch_id is not null then
    if raw_branch_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Branch id is invalid';
    end if;
    requested_branch_id := raw_branch_id::uuid;
  end if;

  return app.resolve_store_branch(target_store_id, requested_branch_id);
end;
$$;

create function public.record_inventory_movement(movement_payload jsonb)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  target_store_id uuid := nullif(movement_payload ->> 'storeId', '')::uuid;
  resolved_branch_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can adjust inventory';
  end if;

  resolved_branch_id := app.branch_from_payload(target_store_id, movement_payload);
  perform set_config('app.nexamint_branch_id', resolved_branch_id::text, true);
  return public.record_inventory_movement_branch_unscoped(movement_payload);
end;
$$;

create function public.create_product_with_opening_stock(product_payload jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  target_store_id uuid := nullif(product_payload ->> 'storeId', '')::uuid;
  resolved_branch_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can create products';
  end if;

  resolved_branch_id := app.branch_from_payload(target_store_id, product_payload);
  perform set_config('app.nexamint_branch_id', resolved_branch_id::text, true);
  return public.create_product_with_opening_stock_branch_unscoped(product_payload);
end;
$$;

create function public.update_product_catalog(product_payload jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  target_store_id uuid := nullif(product_payload ->> 'storeId', '')::uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can edit the product catalog';
  end if;

  return public.update_product_catalog_owner_only(product_payload);
end;
$$;

create function public.record_offline_transaction(
  transaction_payload jsonb,
  terminal_token text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  target_store_id uuid := nullif(transaction_payload ->> 'storeId', '')::uuid;
  payload_branch_id uuid;
  resolved_branch_id uuid;
  shift_branch_id uuid;
  terminal_identity record;
  raw_branch_id text := nullif(transaction_payload ->> 'branchId', '');
  raw_shift_id text := nullif(transaction_payload ->> 'cashShiftId', '');
begin
  if target_store_id is null then
    raise exception 'Transaction payload is missing storeId';
  end if;

  if raw_branch_id is not null then
    if raw_branch_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Transaction branch id is invalid';
    end if;
    payload_branch_id := raw_branch_id::uuid;
  end if;

  if nullif(btrim(coalesce(terminal_token, '')), '') is not null then
    select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null then
      raise exception 'Cashier terminal session is invalid or expired';
    end if;

    resolved_branch_id := terminal_identity.branch_id;
    if payload_branch_id is not null and payload_branch_id <> resolved_branch_id then
      raise exception 'A terminal cannot submit sales for another branch';
    end if;
  else
    if not app.can_manage_store_staff(target_store_id) then
      raise exception 'A registered terminal session is required for sales';
    end if;
    resolved_branch_id := app.resolve_store_branch(target_store_id, payload_branch_id);
  end if;

  if raw_shift_id is not null then
    if raw_shift_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Cash shift id is invalid';
    end if;

    select shift_row.branch_id
    into shift_branch_id
    from public.cash_shifts shift_row
    where shift_row.id = raw_shift_id::uuid
      and shift_row.store_id = target_store_id;

    if shift_branch_id is null or shift_branch_id <> resolved_branch_id then
      raise exception 'Cash shift does not belong to the terminal branch';
    end if;
  end if;

  perform set_config('app.nexamint_branch_id', resolved_branch_id::text, true);
  return public.record_offline_transaction_branch_unscoped(transaction_payload, terminal_token);
end;
$$;

create function public.get_returnable_transaction(
  target_store_id uuid,
  receipt_number text,
  terminal_token text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  manager_identity record;
  normalized_receipt text := nullif(btrim(coalesce(receipt_number, '')), '');
begin
  select * into manager_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
  if manager_identity.member_role is distinct from 'manager' then
    raise exception 'A manager PIN and open manager cash shift are required for returns';
  end if;

  if not exists (
    select 1
    from public.cash_shifts shift_row
    where shift_row.store_id = target_store_id
      and shift_row.branch_id = manager_identity.branch_id
      and shift_row.device_id = manager_identity.device_id
      and shift_row.member_id = manager_identity.member_id
      and shift_row.status = 'open'
  ) then
    raise exception 'A manager PIN and open manager cash shift are required for returns';
  end if;

  if normalized_receipt is null then
    raise exception 'Enter a receipt number';
  end if;

  if not exists (
    select 1
    from public.transactions transaction_row
    where transaction_row.store_id = target_store_id
      and transaction_row.branch_id = manager_identity.branch_id
      and transaction_row.transaction_number = normalized_receipt
      and transaction_row.status = 'completed'
      and coalesce(transaction_row.metadata ->> 'source', '') <> 'return'
  ) then
    raise exception 'Completed source receipt was not found at this branch';
  end if;

  return public.get_returnable_transaction_branch_unscoped(target_store_id, normalized_receipt, terminal_token);
end;
$$;

create function public.process_pos_return(
  target_store_id uuid,
  original_transaction_id uuid,
  return_lines jsonb,
  refund_method text,
  return_reason text,
  terminal_token text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  manager_identity record;
  return_result jsonb;
begin
  select * into manager_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
  if manager_identity.member_role is distinct from 'manager' then
    raise exception 'A manager PIN and open manager cash shift are required for returns';
  end if;

  if not exists (
    select 1
    from public.cash_shifts shift_row
    where shift_row.store_id = target_store_id
      and shift_row.branch_id = manager_identity.branch_id
      and shift_row.device_id = manager_identity.device_id
      and shift_row.member_id = manager_identity.member_id
      and shift_row.status = 'open'
  ) then
    raise exception 'A manager PIN and open manager cash shift are required for returns';
  end if;

  if not exists (
    select 1
    from public.transactions transaction_row
    where transaction_row.id = original_transaction_id
      and transaction_row.store_id = target_store_id
      and transaction_row.branch_id = manager_identity.branch_id
      and transaction_row.status = 'completed'
      and coalesce(transaction_row.metadata ->> 'source', '') <> 'return'
  ) then
    raise exception 'Completed source receipt was not found at this branch';
  end if;

  perform set_config('app.nexamint_branch_id', manager_identity.branch_id::text, true);
  return_result := public.process_pos_return_branch_unscoped(
    target_store_id,
    original_transaction_id,
    return_lines,
    refund_method,
    return_reason,
    terminal_token
  );
  -- Returned cost belongs to owner profitability records, never a manager's
  -- terminal response. The stored transaction remains available to the owner.
  return return_result - 'restockedCost';
end;
$$;

revoke all on function app.ensure_store_default_branch() from public, anon, authenticated;
-- This helper is evaluated by RLS policies, so authenticated owners need
-- execute permission for policy evaluation. It remains inaccessible to anon.
revoke all on function app.can_access_store(uuid) from public, anon;
revoke all on function app.can_manage_store_staff(uuid) from public, anon, authenticated;
revoke all on function app.default_store_branch(uuid) from public, anon, authenticated;
revoke all on function app.resolve_store_branch(uuid, uuid) from public, anon, authenticated;
revoke all on function app.store_has_module(uuid, text) from public, anon, authenticated;
revoke all on function app.cashier_terminal_identity(uuid, text) from public, anon, authenticated;
revoke all on function app.cashier_session_member(uuid, text) from public, anon, authenticated;
revoke all on function app.can_use_cashier_terminal(uuid, text) from public, anon, authenticated;
revoke all on function app.manager_terminal_shift(uuid, text) from public, anon, authenticated;
revoke all on function app.assert_branch_store_integrity() from public, anon, authenticated;
revoke all on function app.assert_store_member_branch_integrity() from public, anon, authenticated;
revoke all on function app.assert_branch_product_integrity() from public, anon, authenticated;
revoke all on function app.assert_branch_product_decrease() from public, anon, authenticated;
revoke all on function app.assign_branch_inventory_movement() from public, anon, authenticated;
revoke all on function app.assign_transaction_branch() from public, anon, authenticated;
revoke all on function app.branch_from_payload(uuid, jsonb) from public, anon, authenticated;
revoke all on function app.seed_branch_inventory_for_branch() from public, anon, authenticated;
revoke all on function app.seed_branch_inventory_for_product() from public, anon, authenticated;

revoke all on function public.record_inventory_movement_branch_unscoped(jsonb) from public, anon, authenticated;
revoke all on function public.create_product_with_opening_stock_branch_unscoped(jsonb) from public, anon, authenticated;
revoke all on function public.update_product_catalog_owner_only(jsonb) from public, anon, authenticated;
revoke all on function public.record_offline_transaction_branch_unscoped(jsonb, text) from public, anon, authenticated;
revoke all on function public.get_returnable_transaction_branch_unscoped(uuid, text, text) from public, anon, authenticated;
revoke all on function public.process_pos_return_branch_unscoped(uuid, uuid, jsonb, text, text, text) from public, anon, authenticated;

revoke all on function public.list_store_branches(uuid) from public;
revoke all on function public.save_store_branch(uuid, uuid, text, text, text, text, boolean) from public;
revoke all on function public.transfer_branch_inventory(uuid, uuid, uuid, uuid, numeric, text) from public;
revoke all on function public.register_cashier_terminal_device(uuid, text, uuid) from public;
revoke all on function public.verify_cashier_pin(uuid, text, text) from public;
revoke all on function public.get_terminal_catalog(uuid, text) from public;
revoke all on function public.get_owner_catalog(uuid, uuid) from public;
revoke all on function public.list_cashier_profiles(uuid) from public;
revoke all on function public.save_cashier_profile(uuid, uuid, text, text, text, boolean, uuid[]) from public;
revoke all on function public.list_cashier_terminal_devices(uuid) from public;
revoke all on function public.revoke_cashier_terminal_device(uuid, uuid) from public;
revoke all on function public.get_active_cash_shift(uuid, text) from public;
revoke all on function public.open_cash_shift(uuid, text, numeric, text) from public;
revoke all on function public.close_cash_shift(uuid, uuid, text, numeric, text) from public;
revoke all on function public.record_inventory_movement(jsonb) from public;
revoke all on function public.create_product_with_opening_stock(jsonb) from public;
revoke all on function public.update_product_catalog(jsonb) from public;
revoke all on function public.record_offline_transaction(jsonb, text) from public;
revoke all on function public.get_returnable_transaction(uuid, text, text) from public;
revoke all on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) from public;

grant execute on function public.list_store_branches(uuid) to authenticated;
grant execute on function public.save_store_branch(uuid, uuid, text, text, text, text, boolean) to authenticated;
grant execute on function public.transfer_branch_inventory(uuid, uuid, uuid, uuid, numeric, text) to authenticated;
grant execute on function public.register_cashier_terminal_device(uuid, text, uuid) to authenticated;
grant execute on function public.verify_cashier_pin(uuid, text, text) to anon, authenticated;
grant execute on function public.get_terminal_catalog(uuid, text) to anon, authenticated;
grant execute on function public.get_owner_catalog(uuid, uuid) to authenticated;
grant execute on function public.list_cashier_profiles(uuid) to authenticated;
grant execute on function public.save_cashier_profile(uuid, uuid, text, text, text, boolean, uuid[]) to authenticated;
grant execute on function public.list_cashier_terminal_devices(uuid) to authenticated;
grant execute on function public.revoke_cashier_terminal_device(uuid, uuid) to authenticated;
grant execute on function public.get_active_cash_shift(uuid, text) to anon, authenticated;
grant execute on function public.open_cash_shift(uuid, text, numeric, text) to anon, authenticated;
grant execute on function public.close_cash_shift(uuid, uuid, text, numeric, text) to anon, authenticated;
grant execute on function public.record_inventory_movement(jsonb) to authenticated;
grant execute on function public.create_product_with_opening_stock(jsonb) to authenticated;
grant execute on function public.update_product_catalog(jsonb) to authenticated;
grant execute on function public.record_offline_transaction(jsonb, text) to anon, authenticated;
grant execute on function public.get_returnable_transaction(uuid, text, text) to anon, authenticated;
grant execute on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) to anon, authenticated;
grant execute on function app.can_access_store(uuid) to authenticated;
