-- Myanmar retail operations: supplier records, wallet/QR payment accounts,
-- daily digital-payment reconciliation, and safe product unit metadata.
--
-- These objects are intentionally accessed through owner/terminal RPCs only.
-- A shop can never select another shop's suppliers, payment accounts, or close
-- figures through the public API.

create table if not exists public.suppliers (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  name text not null,
  contact_name text,
  phone text,
  address text,
  note text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_suppliers_store_active_name
  on public.suppliers (store_id, lower(name))
  where is_active;

create index if not exists idx_suppliers_store_active
  on public.suppliers (store_id, is_active, name);

create table if not exists public.store_payment_accounts (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid references public.branches(id) on delete cascade,
  method text not null check (method in ('mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer')),
  label text not null,
  account_reference text,
  qr_payload text,
  is_default boolean not null default false,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_store_payment_accounts_active_label
  on public.store_payment_accounts (
    store_id,
    coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid),
    lower(label)
  )
  where is_active;

create unique index if not exists idx_store_payment_accounts_default
  on public.store_payment_accounts (
    store_id,
    coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid),
    method
  )
  where is_default and is_active;

create index if not exists idx_store_payment_accounts_store_scope
  on public.store_payment_accounts (store_id, branch_id, is_active, method);

alter table public.inventory_movements
  add column if not exists supplier_id uuid references public.suppliers(id) on delete set null;

create index if not exists idx_inventory_movements_store_supplier
  on public.inventory_movements (store_id, supplier_id, created_at desc)
  where supplier_id is not null;

alter table public.payments
  add column if not exists payment_account_id uuid references public.store_payment_accounts(id) on delete set null;

alter table public.payments
  drop constraint if exists payments_method_check;

alter table public.payments
  add constraint payments_method_check
  check (method in ('cash', 'mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer', 'split'));

alter table public.transaction_returns
  drop constraint if exists transaction_returns_refund_method_check;

alter table public.transaction_returns
  add constraint transaction_returns_refund_method_check
  check (refund_method in ('cash', 'mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer'));

create index if not exists idx_payments_store_account_paid
  on public.payments (store_id, payment_account_id, paid_at desc)
  where payment_account_id is not null;

create table if not exists public.wallet_reconciliations (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid not null references public.branches(id) on delete cascade,
  payment_account_id uuid not null references public.store_payment_accounts(id) on delete restrict,
  business_date date not null,
  actual_amount numeric(14, 2) not null check (actual_amount >= 0),
  note text,
  reconciled_by uuid references auth.users(id) on delete set null,
  reconciled_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, branch_id, payment_account_id, business_date)
);

create index if not exists idx_wallet_reconciliations_store_branch_date
  on public.wallet_reconciliations (store_id, branch_id, business_date desc);

create or replace function app.assert_payment_account_branch()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.branch_id is not null and not exists (
    select 1
    from public.branches branch_row
    where branch_row.id = new.branch_id
      and branch_row.store_id = new.store_id
  ) then
    raise exception 'Payment account branch does not belong to this store';
  end if;

  return new;
end;
$$;

drop trigger if exists assert_payment_account_branch on public.store_payment_accounts;
create trigger assert_payment_account_branch
before insert or update of store_id, branch_id on public.store_payment_accounts
for each row execute function app.assert_payment_account_branch();

create or replace function app.assert_wallet_reconciliation_scope()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  account_store_id uuid;
  account_branch_id uuid;
begin
  select store_id, branch_id
  into account_store_id, account_branch_id
  from public.store_payment_accounts
  where id = new.payment_account_id;

  if account_store_id is null or account_store_id <> new.store_id then
    raise exception 'Payment account does not belong to this store';
  end if;

  if account_branch_id is not null and account_branch_id <> new.branch_id then
    raise exception 'Payment account does not belong to this branch';
  end if;

  if not exists (
    select 1
    from public.branches branch_row
    where branch_row.id = new.branch_id
      and branch_row.store_id = new.store_id
  ) then
    raise exception 'Reconciliation branch does not belong to this store';
  end if;

  return new;
end;
$$;

drop trigger if exists assert_wallet_reconciliation_scope on public.wallet_reconciliations;
create trigger assert_wallet_reconciliation_scope
before insert or update of store_id, branch_id, payment_account_id on public.wallet_reconciliations
for each row execute function app.assert_wallet_reconciliation_scope();

alter table public.suppliers enable row level security;
alter table public.store_payment_accounts enable row level security;
alter table public.wallet_reconciliations enable row level security;

revoke all on table public.suppliers from public, anon, authenticated;
revoke all on table public.store_payment_accounts from public, anon, authenticated;
revoke all on table public.wallet_reconciliations from public, anon, authenticated;

create or replace function public.list_store_suppliers(target_store_id uuid)
returns table (
  id uuid,
  store_id uuid,
  name text,
  contact_name text,
  phone text,
  address text,
  note text,
  is_active boolean,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Supplier access denied';
  end if;

  return query
  select
    supplier_row.id,
    supplier_row.store_id,
    supplier_row.name,
    supplier_row.contact_name,
    supplier_row.phone,
    supplier_row.address,
    supplier_row.note,
    supplier_row.is_active,
    supplier_row.created_at,
    supplier_row.updated_at
  from public.suppliers supplier_row
  where supplier_row.store_id = target_store_id
  order by supplier_row.is_active desc, lower(supplier_row.name), supplier_row.created_at;
end;
$$;

create or replace function public.save_store_supplier(
  target_store_id uuid,
  target_supplier_id uuid,
  supplier_name text,
  supplier_contact_name text default null,
  supplier_phone text default null,
  supplier_address text default null,
  supplier_note text default null,
  supplier_is_active boolean default true
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  normalized_name text := nullif(btrim(coalesce(supplier_name, '')), '');
  normalized_contact_name text := nullif(btrim(coalesce(supplier_contact_name, '')), '');
  normalized_phone text := nullif(btrim(coalesce(supplier_phone, '')), '');
  normalized_address text := nullif(btrim(coalesce(supplier_address, '')), '');
  normalized_note text := nullif(btrim(coalesce(supplier_note, '')), '');
  saved_supplier_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can manage suppliers';
  end if;

  if normalized_name is null or length(normalized_name) > 120 then
    raise exception 'Supplier name is required and must be 120 characters or fewer';
  end if;
  if normalized_contact_name is not null and length(normalized_contact_name) > 100 then
    raise exception 'Supplier contact name must be 100 characters or fewer';
  end if;
  if normalized_phone is not null and length(normalized_phone) > 60 then
    raise exception 'Supplier phone must be 60 characters or fewer';
  end if;
  if normalized_address is not null and length(normalized_address) > 300 then
    raise exception 'Supplier address must be 300 characters or fewer';
  end if;
  if normalized_note is not null and length(normalized_note) > 500 then
    raise exception 'Supplier note must be 500 characters or fewer';
  end if;

  if target_supplier_id is null then
    insert into public.suppliers (
      store_id, name, contact_name, phone, address, note, is_active
    )
    values (
      target_store_id, normalized_name, normalized_contact_name, normalized_phone,
      normalized_address, normalized_note, coalesce(supplier_is_active, true)
    )
    returning id into saved_supplier_id;
  else
    update public.suppliers
    set
      name = normalized_name,
      contact_name = normalized_contact_name,
      phone = normalized_phone,
      address = normalized_address,
      note = normalized_note,
      is_active = coalesce(supplier_is_active, true),
      updated_at = now()
    where id = target_supplier_id
      and store_id = target_store_id
    returning id into saved_supplier_id;

    if saved_supplier_id is null then
      raise exception 'Supplier was not found in this store';
    end if;
  end if;

  return saved_supplier_id;
end;
$$;

create or replace function public.retire_store_supplier(
  target_store_id uuid,
  target_supplier_id uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can manage suppliers';
  end if;

  update public.suppliers
  set is_active = false, updated_at = now()
  where id = target_supplier_id
    and store_id = target_store_id;

  if not found then
    raise exception 'Supplier was not found in this store';
  end if;
end;
$$;

create or replace function public.list_store_payment_accounts(
  target_store_id uuid,
  target_branch_id uuid default null
)
returns table (
  id uuid,
  store_id uuid,
  branch_id uuid,
  method text,
  label text,
  account_reference text,
  qr_payload text,
  is_default boolean,
  is_active boolean,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Payment account access denied';
  end if;

  if target_branch_id is not null and not exists (
    select 1 from public.branches branch_row
    where branch_row.id = target_branch_id and branch_row.store_id = target_store_id
  ) then
    raise exception 'Branch does not belong to this store';
  end if;

  return query
  select
    account.id,
    account.store_id,
    account.branch_id,
    account.method,
    account.label,
    account.account_reference,
    account.qr_payload,
    account.is_default,
    account.is_active,
    account.created_at,
    account.updated_at
  from public.store_payment_accounts account
  where account.store_id = target_store_id
    and (target_branch_id is null or account.branch_id is null or account.branch_id = target_branch_id)
  order by account.is_active desc, account.is_default desc, account.method, lower(account.label);
end;
$$;

create or replace function public.get_terminal_payment_accounts(
  target_store_id uuid,
  terminal_token text
)
returns table (
  id uuid,
  branch_id uuid,
  method text,
  label text,
  account_reference text,
  qr_payload text,
  is_default boolean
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
    account.id,
    account.branch_id,
    account.method,
    account.label,
    account.account_reference,
    account.qr_payload,
    account.is_default
  from public.store_payment_accounts account
  where account.store_id = target_store_id
    and account.is_active = true
    and (account.branch_id is null or account.branch_id = terminal_identity.branch_id)
  order by
    (account.branch_id = terminal_identity.branch_id) desc,
    account.is_default desc,
    account.method,
    lower(account.label);
end;
$$;

create or replace function public.save_store_payment_account(
  target_store_id uuid,
  target_payment_account_id uuid,
  target_branch_id uuid,
  payment_method text,
  account_label text,
  account_reference_value text default null,
  qr_payload_value text default null,
  account_is_default boolean default false,
  account_is_active boolean default true
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  normalized_method text := lower(btrim(coalesce(payment_method, '')));
  normalized_label text := nullif(btrim(coalesce(account_label, '')), '');
  normalized_reference text := nullif(btrim(coalesce(account_reference_value, '')), '');
  normalized_qr_payload text := nullif(btrim(coalesce(qr_payload_value, '')), '');
  saved_account_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can manage payment accounts';
  end if;

  if normalized_method not in ('mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer') then
    raise exception 'Payment method is not supported';
  end if;
  if normalized_label is null or length(normalized_label) > 100 then
    raise exception 'Payment account label is required and must be 100 characters or fewer';
  end if;
  if normalized_reference is not null and length(normalized_reference) > 180 then
    raise exception 'Payment account reference must be 180 characters or fewer';
  end if;
  if normalized_qr_payload is not null and length(normalized_qr_payload) > 2000 then
    raise exception 'QR payload must be 2000 characters or fewer';
  end if;
  if target_branch_id is not null and not exists (
    select 1 from public.branches branch_row
    where branch_row.id = target_branch_id
      and branch_row.store_id = target_store_id
      and branch_row.is_active = true
  ) then
    raise exception 'Payment account branch does not belong to this active store branch';
  end if;

  if coalesce(account_is_default, false) then
    update public.store_payment_accounts
    set is_default = false, updated_at = now()
    where store_id = target_store_id
      and method = normalized_method
      and coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce(target_branch_id, '00000000-0000-0000-0000-000000000000'::uuid)
      and id is distinct from target_payment_account_id;
  end if;

  if target_payment_account_id is null then
    insert into public.store_payment_accounts (
      store_id, branch_id, method, label, account_reference, qr_payload, is_default, is_active
    )
    values (
      target_store_id, target_branch_id, normalized_method, normalized_label,
      normalized_reference, normalized_qr_payload, coalesce(account_is_default, false), coalesce(account_is_active, true)
    )
    returning id into saved_account_id;
  else
    update public.store_payment_accounts
    set
      branch_id = target_branch_id,
      method = normalized_method,
      label = normalized_label,
      account_reference = normalized_reference,
      qr_payload = normalized_qr_payload,
      is_default = coalesce(account_is_default, false),
      is_active = coalesce(account_is_active, true),
      updated_at = now()
    where id = target_payment_account_id
      and store_id = target_store_id
    returning id into saved_account_id;

    if saved_account_id is null then
      raise exception 'Payment account was not found in this store';
    end if;
  end if;

  return saved_account_id;
end;
$$;

create or replace function public.retire_store_payment_account(
  target_store_id uuid,
  target_payment_account_id uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can manage payment accounts';
  end if;

  update public.store_payment_accounts
  set is_active = false, is_default = false, updated_at = now()
  where id = target_payment_account_id
    and store_id = target_store_id;

  if not found then
    raise exception 'Payment account was not found in this store';
  end if;
end;
$$;

create or replace function public.get_wallet_reconciliation(
  target_store_id uuid,
  target_branch_id uuid,
  target_business_date date
)
returns table (
  payment_account_id uuid,
  label text,
  method text,
  expected_amount numeric,
  actual_amount numeric,
  variance numeric,
  note text,
  reconciled_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_branch_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Wallet reconciliation access denied';
  end if;
  if target_business_date is null then
    raise exception 'Business date is required';
  end if;

  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);

  return query
  with account_scope as (
    select account.*
    from public.store_payment_accounts account
    where account.store_id = target_store_id
      and (account.branch_id is null or account.branch_id = resolved_branch_id)
  ), expected_by_account as (
    select
      account.id as account_id,
      coalesce(sum(payment.amount), 0)::numeric as expected_amount
    from account_scope account
    left join (
      select
        payment_row.payment_account_id,
        payment_row.amount
      from public.payments payment_row
      join public.transactions transaction_row
        on transaction_row.id = payment_row.transaction_id
        and transaction_row.store_id = target_store_id
        and transaction_row.branch_id = resolved_branch_id
        and transaction_row.status = 'completed'
        and (transaction_row.created_at at time zone 'Asia/Yangon')::date = target_business_date
      where payment_row.store_id = target_store_id
        and payment_row.status = 'completed'
    ) payment on payment.payment_account_id = account.id
    group by account.id
  )
  select
    account.id,
    account.label,
    account.method,
    coalesce(expected.expected_amount, 0),
    reconciliation.actual_amount,
    case
      when reconciliation.actual_amount is null then null
      else reconciliation.actual_amount - coalesce(expected.expected_amount, 0)
    end,
    reconciliation.note,
    reconciliation.reconciled_at
  from account_scope account
  left join expected_by_account expected on expected.account_id = account.id
  left join public.wallet_reconciliations reconciliation
    on reconciliation.store_id = target_store_id
    and reconciliation.branch_id = resolved_branch_id
    and reconciliation.payment_account_id = account.id
    and reconciliation.business_date = target_business_date
  order by account.is_active desc, account.is_default desc, account.method, lower(account.label);
end;
$$;

create or replace function public.save_wallet_reconciliation(
  target_store_id uuid,
  target_branch_id uuid,
  target_payment_account_id uuid,
  target_business_date date,
  actual_amount_value numeric,
  reconciliation_note text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_branch_id uuid;
  normalized_note text := nullif(btrim(coalesce(reconciliation_note, '')), '');
  saved_reconciliation_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can reconcile payment accounts';
  end if;
  if target_business_date is null then
    raise exception 'Business date is required';
  end if;
  if actual_amount_value is null or actual_amount_value < 0 then
    raise exception 'Actual received amount must be zero or greater';
  end if;
  if normalized_note is not null and length(normalized_note) > 500 then
    raise exception 'Reconciliation note must be 500 characters or fewer';
  end if;

  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);

  if not exists (
    select 1
    from public.store_payment_accounts account
    where account.id = target_payment_account_id
      and account.store_id = target_store_id
      and (account.branch_id is null or account.branch_id = resolved_branch_id)
  ) then
    raise exception 'Payment account does not belong to this branch';
  end if;

  insert into public.wallet_reconciliations (
    store_id, branch_id, payment_account_id, business_date, actual_amount, note, reconciled_by, reconciled_at
  )
  values (
    target_store_id, resolved_branch_id, target_payment_account_id, target_business_date,
    round(actual_amount_value, 2), normalized_note, auth.uid(), now()
  )
  on conflict (store_id, branch_id, payment_account_id, business_date)
  do update set
    actual_amount = excluded.actual_amount,
    note = excluded.note,
    reconciled_by = excluded.reconciled_by,
    reconciled_at = excluded.reconciled_at,
    updated_at = now()
  returning id into saved_reconciliation_id;

  return saved_reconciliation_id;
end;
$$;

create or replace function public.receive_stock_with_supplier(
  target_store_id uuid,
  target_product_id uuid,
  target_branch_id uuid default null,
  received_quantity numeric default null,
  received_unit_cost numeric default null,
  receipt_reference text default null,
  receipt_note text default null,
  movement_id uuid default null,
  target_supplier_id uuid default null
)
returns table (
  inventory_movement_id uuid,
  quantity_after numeric,
  weighted_unit_cost numeric
)
language plpgsql
security definer
set search_path = public
as $$
declare
  receipt_result record;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can receive stock';
  end if;

  if target_supplier_id is not null and not exists (
    select 1
    from public.suppliers supplier_row
    where supplier_row.id = target_supplier_id
      and supplier_row.store_id = target_store_id
      and supplier_row.is_active = true
  ) then
    raise exception 'Supplier does not belong to this active store';
  end if;

  select * into receipt_result
  from public.receive_stock_with_cost(
    target_store_id,
    target_product_id,
    target_branch_id,
    received_quantity,
    received_unit_cost,
    receipt_reference,
    receipt_note,
    movement_id
  );

  update public.inventory_movements
  set supplier_id = target_supplier_id
  where id = receipt_result.inventory_movement_id
    and store_id = target_store_id;

  return query
  select receipt_result.inventory_movement_id, receipt_result.quantity_after, receipt_result.weighted_unit_cost;
end;
$$;

-- Preserve current product creation/update guards, then add optional display
-- metadata. Unit labels are display and receipt terminology only; stock stays
-- in the product's base unit so inventory math remains unambiguous.
do $$
begin
  if to_regprocedure('public.create_product_with_opening_stock_myanmar_ops_base(jsonb)') is null
    and to_regprocedure('public.create_product_with_opening_stock(jsonb)') is not null then
    alter function public.create_product_with_opening_stock(jsonb)
      rename to create_product_with_opening_stock_myanmar_ops_base;
  end if;

  if to_regprocedure('public.update_product_catalog_myanmar_ops_base(jsonb)') is null
    and to_regprocedure('public.update_product_catalog(jsonb)') is not null then
    alter function public.update_product_catalog(jsonb)
      rename to update_product_catalog_myanmar_ops_base;
  end if;

  if to_regprocedure('public.record_offline_transaction_myanmar_ops_base(jsonb,text)') is null
    and to_regprocedure('public.record_offline_transaction(jsonb,text)') is not null then
    alter function public.record_offline_transaction(jsonb, text)
      rename to record_offline_transaction_myanmar_ops_base;
  end if;
end;
$$;

create function public.create_product_with_opening_stock(product_payload jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  saved_product_id uuid;
  target_store_id uuid := nullif(product_payload ->> 'storeId', '')::uuid;
  normalized_unit_label text := nullif(btrim(coalesce(product_payload ->> 'unitLabel', '')), '');
  normalized_shelf_code text := nullif(btrim(coalesce(product_payload ->> 'shelfCode', '')), '');
  metadata_patch jsonb := '{}'::jsonb;
begin
  if normalized_unit_label is not null and length(normalized_unit_label) > 32 then
    raise exception 'Unit label must be 32 characters or fewer';
  end if;
  if normalized_shelf_code is not null and length(normalized_shelf_code) > 60 then
    raise exception 'Shelf code must be 60 characters or fewer';
  end if;

  saved_product_id := public.create_product_with_opening_stock_myanmar_ops_base(product_payload);

  if product_payload ? 'unitLabel' then
    metadata_patch := metadata_patch || jsonb_build_object('unitLabel', coalesce(normalized_unit_label, 'pcs'));
  end if;
  if product_payload ? 'shelfCode' then
    metadata_patch := metadata_patch || jsonb_build_object('shelfCode', normalized_shelf_code);
  end if;

  if metadata_patch <> '{}'::jsonb then
    update public.products
    set custom_fields = coalesce(custom_fields, '{}'::jsonb) || metadata_patch,
        updated_at = now()
    where id = saved_product_id
      and store_id = target_store_id;
  end if;

  return saved_product_id;
end;
$$;

create function public.update_product_catalog(product_payload jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  saved_product_id uuid;
  target_store_id uuid := nullif(product_payload ->> 'storeId', '')::uuid;
  normalized_unit_label text := nullif(btrim(coalesce(product_payload ->> 'unitLabel', '')), '');
  normalized_shelf_code text := nullif(btrim(coalesce(product_payload ->> 'shelfCode', '')), '');
  metadata_patch jsonb := '{}'::jsonb;
begin
  if normalized_unit_label is not null and length(normalized_unit_label) > 32 then
    raise exception 'Unit label must be 32 characters or fewer';
  end if;
  if normalized_shelf_code is not null and length(normalized_shelf_code) > 60 then
    raise exception 'Shelf code must be 60 characters or fewer';
  end if;

  saved_product_id := public.update_product_catalog_myanmar_ops_base(product_payload);

  if product_payload ? 'unitLabel' then
    metadata_patch := metadata_patch || jsonb_build_object('unitLabel', coalesce(normalized_unit_label, 'pcs'));
  end if;
  if product_payload ? 'shelfCode' then
    metadata_patch := metadata_patch || jsonb_build_object('shelfCode', normalized_shelf_code);
  end if;

  if metadata_patch <> '{}'::jsonb then
    update public.products
    set custom_fields = coalesce(custom_fields, '{}'::jsonb) || metadata_patch,
        updated_at = now()
    where id = saved_product_id
      and store_id = target_store_id;
  end if;

  return saved_product_id;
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
  terminal_identity record;
  payment_item jsonb;
  normalized_method text;
  raw_account_id text;
  selected_account_id uuid;
  selected_account record;
  saved_transaction_id uuid;
  saved_payment_id uuid;
  payment_accounts jsonb;
begin
  if target_store_id is null then
    raise exception 'Transaction payload is missing storeId';
  end if;

  if nullif(transaction_payload ->> 'branchId', '') is not null then
    if transaction_payload ->> 'branchId' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Transaction branch id is invalid';
    end if;
    payload_branch_id := (transaction_payload ->> 'branchId')::uuid;
  end if;

  if nullif(btrim(coalesce(terminal_token, '')), '') is not null then
    select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null then
      raise exception 'Cashier terminal session is invalid or expired';
    end if;
    resolved_branch_id := terminal_identity.branch_id;
  else
    resolved_branch_id := app.resolve_store_branch(target_store_id, payload_branch_id);
  end if;

  for payment_item in select value from jsonb_array_elements(coalesce(transaction_payload -> 'payments', '[]'::jsonb))
  loop
    normalized_method := lower(btrim(coalesce(payment_item ->> 'method', '')));
    if normalized_method not in ('cash', 'mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer', 'split') then
      raise exception 'Payment method is not supported';
    end if;

    raw_account_id := nullif(btrim(coalesce(payment_item ->> 'paymentAccountId', '')), '');
    if raw_account_id is null then
      continue;
    end if;
    if raw_account_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Payment account id is invalid';
    end if;
    if normalized_method in ('cash', 'split') then
      raise exception 'Cash and split payments cannot use a wallet payment account';
    end if;

    selected_account_id := raw_account_id::uuid;
    select * into selected_account
    from public.store_payment_accounts account
    where account.id = selected_account_id
      and account.store_id = target_store_id
      and account.is_active = true;

    if selected_account.id is null then
      raise exception 'Payment account does not belong to this active store';
    end if;
    if selected_account.method <> normalized_method then
      raise exception 'Payment account does not match the selected payment method';
    end if;
    if selected_account.branch_id is not null and selected_account.branch_id <> resolved_branch_id then
      raise exception 'Payment account does not belong to this terminal branch';
    end if;
  end loop;

  saved_transaction_id := public.record_offline_transaction_myanmar_ops_base(transaction_payload, terminal_token);

  for payment_item in select value from jsonb_array_elements(coalesce(transaction_payload -> 'payments', '[]'::jsonb))
  loop
    raw_account_id := nullif(btrim(coalesce(payment_item ->> 'paymentAccountId', '')), '');
    if raw_account_id is null then
      continue;
    end if;

    normalized_method := lower(btrim(coalesce(payment_item ->> 'method', '')));
    selected_account_id := raw_account_id::uuid;
    select payment.id into saved_payment_id
    from public.payments payment
    where payment.transaction_id = saved_transaction_id
      and payment.store_id = target_store_id
      and payment.payment_account_id is null
      and payment.method = normalized_method
      and payment.amount = coalesce(nullif(payment_item ->> 'amount', '')::numeric, 0)
      and payment.reference is not distinct from nullif(btrim(coalesce(payment_item ->> 'reference', '')), '')
    order by payment.paid_at, payment.id
    limit 1;

    if saved_payment_id is not null then
      update public.payments
      set
        payment_account_id = selected_account_id,
        metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
          'paymentAccountId', selected_account_id,
          'paymentAccountLabel', payment_item ->> 'paymentAccountLabel'
        )
      where id = saved_payment_id;
    end if;
  end loop;

  select coalesce(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', account.id,
        'label', account.label,
        'method', account.method,
        'amount', payment.amount
      ))
      order by payment.paid_at, payment.id
    ) filter (where account.id is not null),
    '[]'::jsonb
  )
  into payment_accounts
  from public.payments payment
  left join public.store_payment_accounts account on account.id = payment.payment_account_id
  where payment.transaction_id = saved_transaction_id;

  update public.transactions
  set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('paymentAccounts', payment_accounts)
  where id = saved_transaction_id
    and store_id = target_store_id;

  return saved_transaction_id;
end;
$$;

-- The original return function predates Myanmar QR wallets. Keep its stock,
-- tax, shift, manager, and branch safeguards intact, then translate the new
-- wallet names around that trusted core and attach the configured default
-- account so a refund reduces the correct wallet reconciliation total.
create or replace function public.process_pos_return(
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
  normalized_method text := lower(btrim(coalesce(refund_method, '')));
  delegated_method text;
  return_result jsonb;
  return_transaction_id uuid;
  default_payment_account_id uuid;
begin
  if normalized_method not in ('cash', 'mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer') then
    raise exception 'Choose a supported refund method';
  end if;

  select * into manager_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);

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

  -- The existing audited core predates these wallet identifiers. It accepts
  -- KBZPay as a temporary internal method; the real method is restored below
  -- before this call returns and before reconciliation reads the payment.
  delegated_method := case
    when normalized_method in ('mmqr', 'aya_pay', 'cb_pay') then 'kbzpay'
    else normalized_method
  end;

  perform set_config('app.nexamint_branch_id', manager_identity.branch_id::text, true);
  return_result := public.process_pos_return_branch_unscoped(
    target_store_id,
    original_transaction_id,
    return_lines,
    delegated_method,
    return_reason,
    terminal_token
  );

  return_transaction_id := nullif(return_result ->> 'id', '')::uuid;
  if return_transaction_id is null then
    raise exception 'Return did not create a refund transaction';
  end if;

  if normalized_method <> 'cash' then
    select account.id
    into default_payment_account_id
    from public.store_payment_accounts account
    where account.store_id = target_store_id
      and account.method = normalized_method
      and account.is_active = true
      and account.is_default = true
      and (account.branch_id is null or account.branch_id = manager_identity.branch_id)
    order by case when account.branch_id = manager_identity.branch_id then 0 else 1 end
    limit 1;
  end if;

  update public.transaction_returns return_row
  set refund_method = normalized_method
  where return_row.store_id = target_store_id
    and return_row.return_transaction_id = return_transaction_id;

  update public.payments payment
  set
    method = normalized_method,
    payment_account_id = default_payment_account_id,
    metadata = coalesce(payment.metadata, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
      'refundMethod', normalized_method,
      'paymentAccountId', default_payment_account_id
    ))
  where payment.store_id = target_store_id
    and payment.transaction_id = return_transaction_id
    and payment.status = 'completed'
    and coalesce(payment.metadata ->> 'source', '') = 'return';

  update public.transactions transaction_row
  set metadata = coalesce(transaction_row.metadata, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
    'refundMethod', normalized_method,
    'paymentAccountId', default_payment_account_id
  ))
  where transaction_row.id = return_transaction_id
    and transaction_row.store_id = target_store_id;

  -- Returned cost belongs to owner profitability records, never a manager's
  -- terminal response. The stored transaction remains available to the owner.
  return (return_result || jsonb_build_object('refundMethod', normalized_method)) - 'restockedCost';
end;
$$;

-- Cashier catalog data is intentionally cost-free but retains the unit and
-- shelf terminology the terminal needs to sell and find items correctly.
create or replace function public.get_terminal_catalog(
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
  select * into terminal_identity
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
  order by product_row.created_at desc;
end;
$$;

revoke all on function app.assert_payment_account_branch() from public, anon, authenticated;
revoke all on function app.assert_wallet_reconciliation_scope() from public, anon, authenticated;
revoke all on function public.list_store_suppliers(uuid) from public;
revoke all on function public.save_store_supplier(uuid, uuid, text, text, text, text, text, boolean) from public;
revoke all on function public.retire_store_supplier(uuid, uuid) from public;
revoke all on function public.list_store_payment_accounts(uuid, uuid) from public;
revoke all on function public.get_terminal_payment_accounts(uuid, text) from public;
revoke all on function public.save_store_payment_account(uuid, uuid, uuid, text, text, text, text, boolean, boolean) from public;
revoke all on function public.retire_store_payment_account(uuid, uuid) from public;
revoke all on function public.get_wallet_reconciliation(uuid, uuid, date) from public;
revoke all on function public.save_wallet_reconciliation(uuid, uuid, uuid, date, numeric, text) from public;
revoke all on function public.receive_stock_with_supplier(uuid, uuid, uuid, numeric, numeric, text, text, uuid, uuid) from public;
revoke all on function public.create_product_with_opening_stock_myanmar_ops_base(jsonb) from public, anon, authenticated;
revoke all on function public.update_product_catalog_myanmar_ops_base(jsonb) from public, anon, authenticated;
revoke all on function public.record_offline_transaction_myanmar_ops_base(jsonb, text) from public, anon, authenticated;
revoke all on function public.create_product_with_opening_stock(jsonb) from public;
revoke all on function public.update_product_catalog(jsonb) from public;
revoke all on function public.record_offline_transaction(jsonb, text) from public;
revoke all on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) from public;
revoke all on function public.get_terminal_catalog(uuid, text) from public;

grant execute on function public.list_store_suppliers(uuid) to authenticated;
grant execute on function public.save_store_supplier(uuid, uuid, text, text, text, text, text, boolean) to authenticated;
grant execute on function public.retire_store_supplier(uuid, uuid) to authenticated;
grant execute on function public.list_store_payment_accounts(uuid, uuid) to authenticated;
grant execute on function public.get_terminal_payment_accounts(uuid, text) to anon, authenticated;
grant execute on function public.save_store_payment_account(uuid, uuid, uuid, text, text, text, text, boolean, boolean) to authenticated;
grant execute on function public.retire_store_payment_account(uuid, uuid) to authenticated;
grant execute on function public.get_wallet_reconciliation(uuid, uuid, date) to authenticated;
grant execute on function public.save_wallet_reconciliation(uuid, uuid, uuid, date, numeric, text) to authenticated;
grant execute on function public.receive_stock_with_supplier(uuid, uuid, uuid, numeric, numeric, text, text, uuid, uuid) to authenticated;
grant execute on function public.create_product_with_opening_stock(jsonb) to authenticated;
grant execute on function public.update_product_catalog(jsonb) to authenticated;
grant execute on function public.record_offline_transaction(jsonb, text) to anon, authenticated;
grant execute on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) to anon, authenticated;
grant execute on function public.get_terminal_catalog(uuid, text) to anon, authenticated;
