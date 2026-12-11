-- Owner-only financial management and accrual-style reporting.
-- Existing operating_expenses remain untouched as historical, immediately-paid records.

alter table public.store_modules
  drop constraint if exists store_modules_supported_module_key;
alter table public.store_modules
  add constraint store_modules_supported_module_key
  check (module_key in (
    'manual_sales', 'camera_scan', 'hardware_scan', 'counters', 'customers',
    'reports', 'browser_print', 'escpos_print', 'multi_branch',
    'expense_management', 'profit_loss_reports', 'open_orders',
    'business_calculator', 'business_targets'
  ));

alter table public.platform_clients
  drop constraint if exists platform_clients_supported_modules;
alter table public.platform_clients
  add constraint platform_clients_supported_modules
  check (
    cardinality(modules) > 0
    and modules <@ array[
      'manual_sales', 'camera_scan', 'hardware_scan', 'counters', 'customers',
      'reports', 'browser_print', 'escpos_print', 'multi_branch',
      'expense_management', 'profit_loss_reports', 'open_orders',
      'business_calculator', 'business_targets'
    ]::text[]
  );

alter table public.shop_presets
  drop constraint if exists shop_presets_supported_defaults;
alter table public.shop_presets
  add constraint shop_presets_supported_defaults
  check (
    cardinality(default_modules) > 0
    and default_modules <@ array[
      'manual_sales', 'camera_scan', 'hardware_scan', 'counters', 'customers',
      'reports', 'browser_print', 'escpos_print', 'multi_branch',
      'expense_management', 'profit_loss_reports', 'open_orders',
      'business_calculator', 'business_targets'
    ]::text[]
    and default_tracking_modes = array['simple']::text[]
  );

update public.shop_presets preset
set default_modules = (
  select array_agg(module_key order by module_key)
  from (
    select distinct unnest(preset.default_modules || array[
      'expense_management', 'profit_loss_reports', 'open_orders',
      'business_calculator', 'business_targets'
    ]::text[]) as module_key
  ) modules
);

-- These five capabilities ship in the current NexaMint core package. Existing
-- shops receive their entitlement without changing any module they had disabled.
update public.platform_clients client
set modules = (
  select array_agg(module_key order by module_key)
  from (
    select distinct unnest(client.modules || array[
      'expense_management', 'profit_loss_reports', 'open_orders',
      'business_calculator', 'business_targets'
    ]::text[]) as module_key
  ) modules
)
where client.is_active;

insert into public.store_modules (store_id, module_key, is_enabled)
select client.store_id, module_key, true
from public.platform_clients client
cross join unnest(array[
  'expense_management', 'profit_loss_reports', 'open_orders',
  'business_calculator', 'business_targets'
]::text[]) as modules(module_key)
where client.store_id is not null and client.is_active
on conflict (store_id, module_key) do nothing;

alter table public.stores
  add column if not exists premises_type text not null default 'owned';
alter table public.stores
  drop constraint if exists stores_premises_type_check;
alter table public.stores
  add constraint stores_premises_type_check
  check (premises_type in ('owned', 'rented', 'provided'));

create table if not exists public.expense_categories (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 100),
  description text,
  category_type text not null check (category_type in ('operating_expense', 'other_income', 'other_expense')),
  is_system boolean not null default false,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, id)
);

create unique index if not exists idx_expense_categories_store_name
  on public.expense_categories (store_id, lower(name));

create table if not exists public.expenses (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid references public.branches(id) on delete restrict,
  category_id uuid not null references public.expense_categories(id) on delete restrict,
  title text not null check (length(btrim(title)) between 1 and 180),
  description text,
  amount numeric(14, 2) not null check (amount > 0),
  currency text not null default 'MMK' check (currency ~ '^[A-Z]{3}$'),
  incurred_on date not null,
  accounting_period date not null,
  due_date date,
  payment_status text not null default 'unpaid'
    check (payment_status in ('unpaid', 'partially_paid', 'paid', 'voided')),
  recipient text,
  reference_number text,
  notes text,
  recurring_template_id uuid,
  recurrence_date date,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  voided_at timestamptz,
  voided_by uuid references auth.users(id) on delete set null,
  void_reason text,
  constraint expenses_void_fields_check check (
    (payment_status <> 'voided' and voided_at is null and voided_by is null and void_reason is null)
    or (payment_status = 'voided' and voided_at is not null and voided_by is not null
      and length(btrim(coalesce(void_reason, ''))) > 0)
  ),
  constraint expenses_recurrence_pair_check check (
    (recurring_template_id is null and recurrence_date is null)
    or (recurring_template_id is not null and recurrence_date is not null)
  )
);

create table if not exists public.recurring_expense_templates (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid references public.branches(id) on delete restrict,
  category_id uuid not null references public.expense_categories(id) on delete restrict,
  title text not null check (length(btrim(title)) between 1 and 180),
  description text,
  amount numeric(14, 2) not null check (amount > 0),
  currency text not null default 'MMK' check (currency ~ '^[A-Z]{3}$'),
  frequency text not null check (frequency in ('weekly', 'monthly', 'quarterly', 'yearly')),
  start_date date not null,
  end_date date,
  next_generation_date date not null,
  is_active boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (end_date is null or end_date >= start_date),
  unique (store_id, id)
);

alter table public.expenses
  drop constraint if exists expenses_recurring_template_scope_fkey;
alter table public.expenses
  add constraint expenses_recurring_template_scope_fkey
  foreign key (store_id, recurring_template_id)
  references public.recurring_expense_templates(store_id, id)
  on delete restrict;

create unique index if not exists idx_expenses_recurring_idempotency
  on public.expenses (recurring_template_id, recurrence_date)
  where recurring_template_id is not null;
create index if not exists idx_expenses_store_incurred
  on public.expenses (store_id, incurred_on desc, created_at desc);
create index if not exists idx_expenses_branch_incurred
  on public.expenses (store_id, branch_id, incurred_on desc, payment_status);
create index if not exists idx_recurring_expenses_due
  on public.recurring_expense_templates (store_id, next_generation_date)
  where is_active;

create table if not exists public.expense_payments (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  expense_id uuid not null references public.expenses(id) on delete restrict,
  amount numeric(14, 2) not null check (amount > 0),
  payment_method text not null check (payment_method in (
    'cash', 'mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer', 'external'
  )),
  payment_account_id uuid references public.store_payment_accounts(id) on delete restrict,
  paid_at timestamptz not null default now(),
  reference_number text,
  notes text,
  status text not null default 'active' check (status in ('active', 'voided')),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  voided_at timestamptz,
  voided_by uuid references auth.users(id) on delete set null,
  void_reason text,
  constraint expense_payments_void_fields_check check (
    (status = 'active' and voided_at is null and voided_by is null and void_reason is null)
    or (status = 'voided' and voided_at is not null and voided_by is not null
      and length(btrim(coalesce(void_reason, ''))) > 0)
  )
);

create index if not exists idx_expense_payments_store_paid
  on public.expense_payments (store_id, paid_at desc, status);
create index if not exists idx_expense_payments_expense
  on public.expense_payments (expense_id, paid_at);

create table if not exists public.financial_audit_log (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid references public.branches(id) on delete set null,
  actor_user_id uuid references auth.users(id) on delete set null,
  action text not null,
  entity_type text not null,
  entity_id uuid not null,
  before_data jsonb,
  after_data jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_financial_audit_store_created
  on public.financial_audit_log (store_id, created_at desc);

create or replace function app.assert_expense_scope()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  category_store_id uuid;
  category_name text;
  branch_store_id uuid;
  premises_value text;
begin
  select category.store_id, category.name
  into category_store_id, category_name
  from public.expense_categories category
  where category.id = new.category_id;

  if category_store_id is null or category_store_id <> new.store_id then
    raise exception 'Expense category does not belong to this shop';
  end if;

  if new.branch_id is not null then
    select branch.store_id into branch_store_id
    from public.branches branch where branch.id = new.branch_id;
    if branch_store_id is null or branch_store_id <> new.store_id then
      raise exception 'Expense branch does not belong to this shop';
    end if;
  end if;

  select store.premises_type into premises_value
  from public.stores store where store.id = new.store_id;
  if lower(btrim(category_name)) = 'rent' and premises_value <> 'rented' then
    raise exception 'Rent can only be recorded for a rented premises';
  end if;

  new.accounting_period := date_trunc('month', new.incurred_on)::date;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists assert_expense_scope on public.expenses;
create trigger assert_expense_scope
before insert or update of store_id, branch_id, category_id, incurred_on
on public.expenses
for each row execute function app.assert_expense_scope();

create or replace function app.assert_expense_payment_scope()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  expense_store_id uuid;
  expense_branch_id uuid;
  account_store_id uuid;
  account_branch_id uuid;
  account_method text;
begin
  select expense.store_id, expense.branch_id
  into expense_store_id, expense_branch_id
  from public.expenses expense where expense.id = new.expense_id;
  if expense_store_id is null or expense_store_id <> new.store_id then
    raise exception 'Payment expense does not belong to this shop';
  end if;

  if new.payment_method in ('mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer') then
    if new.payment_account_id is null then
      raise exception 'Select the wallet or bank account used for this payment';
    end if;
    select account.store_id, account.branch_id, account.method
    into account_store_id, account_branch_id, account_method
    from public.store_payment_accounts account
    where account.id = new.payment_account_id and account.is_active;
    if account_store_id is null or account_store_id <> new.store_id
      or (account_branch_id is not null and account_branch_id <> expense_branch_id)
      or account_method <> new.payment_method then
      raise exception 'Payment account does not match this shop, branch, or payment method';
    end if;
  elsif new.payment_account_id is not null then
    raise exception 'Cash and external payments cannot use a merchant wallet account';
  end if;
  return new;
end;
$$;

drop trigger if exists assert_expense_payment_scope on public.expense_payments;
create trigger assert_expense_payment_scope
before insert or update of store_id, expense_id, payment_method, payment_account_id
on public.expense_payments
for each row execute function app.assert_expense_payment_scope();

create or replace function app.seed_expense_categories(target_store_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.expense_categories (store_id, name, category_type, is_system)
  select target_store_id, defaults.name, defaults.category_type, true
  from (values
    ('Employee salaries', 'operating_expense'),
    ('Rent', 'operating_expense'),
    ('Electricity', 'operating_expense'),
    ('Water', 'operating_expense'),
    ('Internet and communication', 'operating_expense'),
    ('Transportation', 'operating_expense'),
    ('Packaging', 'operating_expense'),
    ('Cleaning and supplies', 'operating_expense'),
    ('Marketing', 'operating_expense'),
    ('Maintenance', 'operating_expense'),
    ('Software and subscriptions', 'operating_expense'),
    ('Bank and payment fees', 'operating_expense'),
    ('Licenses and permits', 'operating_expense'),
    ('Insurance', 'operating_expense'),
    ('Professional services', 'operating_expense'),
    ('Other operating expenses', 'operating_expense'),
    ('Interest expense', 'other_expense'),
    ('Other income', 'other_income')
  ) as defaults(name, category_type)
  where not exists (
    select 1 from public.expense_categories existing
    where existing.store_id = target_store_id and lower(existing.name) = lower(defaults.name)
  );
end;
$$;

alter table public.expense_categories enable row level security;
alter table public.expenses enable row level security;
alter table public.expense_payments enable row level security;
alter table public.recurring_expense_templates enable row level security;
alter table public.financial_audit_log enable row level security;
revoke all on table public.expense_categories, public.expenses, public.expense_payments,
  public.recurring_expense_templates, public.financial_audit_log from public, anon, authenticated;

create or replace function public.list_expense_categories(target_store_id uuid)
returns table (
  id uuid, store_id uuid, name text, description text, category_type text,
  is_system boolean, is_active boolean
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'expense_management') then
    raise exception 'Owner access to expense categories is required';
  end if;
  perform app.seed_expense_categories(target_store_id);
  return query
  select category.id, category.store_id, category.name, category.description,
    category.category_type, category.is_system, category.is_active
  from public.expense_categories category
  where category.store_id = target_store_id
  order by category.is_active desc, category.category_type, lower(category.name);
end;
$$;

create or replace function public.save_expense_category(
  target_store_id uuid,
  target_category_id uuid,
  category_name text,
  category_description text,
  target_category_type text,
  category_is_active boolean
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare saved_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'expense_management') then
    raise exception 'Only the shop owner can manage expense categories';
  end if;
  if length(btrim(coalesce(category_name, ''))) not between 1 and 100
    or target_category_type not in ('operating_expense', 'other_income', 'other_expense') then
    raise exception 'Expense category details are invalid';
  end if;
  if target_category_id is null then
    insert into public.expense_categories(store_id, name, description, category_type, is_system, is_active)
    values (target_store_id, btrim(category_name), nullif(btrim(coalesce(category_description, '')), ''),
      target_category_type, false, coalesce(category_is_active, true))
    returning id into saved_id;
  else
    update public.expense_categories
    set name = btrim(category_name),
      description = nullif(btrim(coalesce(category_description, '')), ''),
      category_type = target_category_type, is_active = coalesce(category_is_active, true), updated_at = now()
    where id = target_category_id and store_id = target_store_id and not is_system
    returning id into saved_id;
    if saved_id is null then raise exception 'Custom expense category was not found'; end if;
  end if;
  insert into public.financial_audit_log(store_id, actor_user_id, action, entity_type, entity_id, after_data)
  values (target_store_id, auth.uid(), case when target_category_id is null then 'created' else 'updated' end,
    'expense_category', saved_id, jsonb_build_object('name', btrim(category_name), 'type', target_category_type));
  return saved_id;
end;
$$;

create or replace function public.list_expenses(
  target_store_id uuid,
  target_branch_id uuid,
  start_date date,
  end_date date,
  target_category_id uuid,
  include_voided boolean
)
returns table (
  id uuid, store_id uuid, branch_id uuid, branch_name text, category_id uuid,
  category_name text, category_type text, title text, description text, amount numeric,
  currency text, incurred_on date, accounting_period date, due_date date,
  payment_status text, recipient text, reference_number text, notes text,
  paid_amount numeric, outstanding_amount numeric, payments jsonb,
  created_at timestamptz, updated_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'expense_management') then
    raise exception 'Owner access to expenses is required';
  end if;
  if start_date is not null and end_date is not null and start_date > end_date then
    raise exception 'Expense date range is invalid';
  end if;
  if target_branch_id is not null and not exists (
    select 1 from public.branches branch where branch.id = target_branch_id and branch.store_id = target_store_id
  ) then raise exception 'Expense branch does not belong to this shop'; end if;

  return query
  select expense.id, expense.store_id, expense.branch_id, branch.name,
    category.id, category.name, category.category_type, expense.title, expense.description,
    expense.amount, expense.currency, expense.incurred_on, expense.accounting_period,
    expense.due_date, expense.payment_status, expense.recipient, expense.reference_number,
    expense.notes, coalesce(paid.paid_amount, 0),
    case when expense.payment_status = 'voided' then 0 else greatest(expense.amount - coalesce(paid.paid_amount, 0), 0) end,
    coalesce(paid.payment_rows, '[]'::jsonb), expense.created_at, expense.updated_at
  from public.expenses expense
  join public.expense_categories category on category.id = expense.category_id
  left join public.branches branch on branch.id = expense.branch_id
  left join lateral (
    select sum(payment.amount) filter (where payment.status = 'active') as paid_amount,
      jsonb_agg(jsonb_build_object(
        'id', payment.id, 'amount', payment.amount, 'paymentMethod', payment.payment_method,
        'paymentAccountId', payment.payment_account_id, 'paidAt', payment.paid_at,
        'referenceNumber', payment.reference_number, 'notes', payment.notes, 'status', payment.status
      ) order by payment.paid_at) as payment_rows
    from public.expense_payments payment
    where payment.expense_id = expense.id and payment.store_id = target_store_id
  ) paid on true
  where expense.store_id = target_store_id
    and (target_branch_id is null or expense.branch_id = target_branch_id or expense.branch_id is null)
    and (start_date is null or expense.incurred_on >= start_date)
    and (end_date is null or expense.incurred_on <= end_date)
    and (target_category_id is null or expense.category_id = target_category_id)
    and (coalesce(include_voided, false) or expense.payment_status <> 'voided')
  order by expense.incurred_on desc, expense.created_at desc;
end;
$$;

create or replace function public.save_expense(
  target_store_id uuid,
  target_expense_id uuid,
  target_branch_id uuid,
  target_category_id uuid,
  expense_title text,
  expense_description text,
  expense_amount numeric,
  expense_incurred_on date,
  expense_due_date date,
  expense_recipient text,
  expense_reference text,
  expense_notes text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  saved_id uuid;
  currency_value text;
  old_row public.expenses%rowtype;
  category_type_value text;
  premises_value text;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'expense_management') then
    raise exception 'Only the shop owner can manage expenses';
  end if;
  if length(btrim(coalesce(expense_title, ''))) not between 1 and 180
    or expense_amount is null or expense_amount <= 0 or expense_amount > 999999999999.99
    or expense_incurred_on is null then
    raise exception 'Expense title, date, and positive amount are required';
  end if;
  if target_branch_id is not null and not exists (
    select 1 from public.branches branch
    where branch.id = target_branch_id and branch.store_id = target_store_id
  ) then raise exception 'Expense branch does not belong to this shop'; end if;
  select category.category_type, store.currency, store.premises_type
  into category_type_value, currency_value, premises_value
  from public.expense_categories category
  join public.stores store on store.id = category.store_id
  where category.id = target_category_id and category.store_id = target_store_id and category.is_active;
  if category_type_value is null then raise exception 'Select an active expense category'; end if;
  if exists (
    select 1 from public.expense_categories category
    where category.id = target_category_id and lower(btrim(category.name)) = 'rent'
  ) and premises_value <> 'rented' then
    raise exception 'Rent can only be recorded when premises are rented';
  end if;

  if target_expense_id is null then
    insert into public.expenses (
      store_id, branch_id, category_id, title, description, amount, currency,
      incurred_on, accounting_period, due_date, recipient, reference_number, notes, created_by
    ) values (
      target_store_id, target_branch_id, target_category_id, btrim(expense_title),
      nullif(btrim(coalesce(expense_description, '')), ''), round(expense_amount, 2), currency_value,
      expense_incurred_on, date_trunc('month', expense_incurred_on)::date, expense_due_date,
      nullif(btrim(coalesce(expense_recipient, '')), ''), nullif(btrim(coalesce(expense_reference, '')), ''),
      nullif(btrim(coalesce(expense_notes, '')), ''), auth.uid()
    ) returning id into saved_id;
    insert into public.financial_audit_log(store_id, branch_id, actor_user_id, action, entity_type, entity_id, after_data)
    values (target_store_id, target_branch_id, auth.uid(), 'created', 'expense', saved_id,
      jsonb_build_object('title', btrim(expense_title), 'amount', round(expense_amount, 2), 'incurred_on', expense_incurred_on));
  else
    select * into old_row from public.expenses
    where id = target_expense_id and store_id = target_store_id for update;
    if old_row.id is null or old_row.payment_status <> 'unpaid'
      or exists (select 1 from public.expense_payments payment where payment.expense_id = target_expense_id and payment.status = 'active') then
      raise exception 'Only an unpaid expense without payments can be edited';
    end if;
    update public.expenses set
      branch_id = target_branch_id, category_id = target_category_id, title = btrim(expense_title),
      description = nullif(btrim(coalesce(expense_description, '')), ''), amount = round(expense_amount, 2),
      currency = currency_value, incurred_on = expense_incurred_on,
      accounting_period = date_trunc('month', expense_incurred_on)::date, due_date = expense_due_date,
      recipient = nullif(btrim(coalesce(expense_recipient, '')), ''),
      reference_number = nullif(btrim(coalesce(expense_reference, '')), ''),
      notes = nullif(btrim(coalesce(expense_notes, '')), ''), updated_at = now()
    where id = target_expense_id and store_id = target_store_id returning id into saved_id;
    insert into public.financial_audit_log(store_id, branch_id, actor_user_id, action, entity_type, entity_id, before_data, after_data)
    values (target_store_id, old_row.branch_id, auth.uid(), 'updated', 'expense', saved_id,
      to_jsonb(old_row), jsonb_build_object('title', btrim(expense_title), 'amount', round(expense_amount, 2), 'incurred_on', expense_incurred_on));
  end if;
  return saved_id;
end;
$$;

create or replace function public.record_expense_payment(
  target_store_id uuid,
  target_expense_id uuid,
  payment_amount numeric,
  payment_method_value text,
  payment_account_id_value uuid,
  payment_paid_at timestamptz,
  payment_reference text,
  payment_notes text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  expense_row public.expenses%rowtype;
  paid_total numeric;
  payment_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'expense_management') then
    raise exception 'Only the shop owner can record expense payments';
  end if;
  if payment_amount is null or payment_amount <= 0 or payment_amount > 999999999999.99 then
    raise exception 'Payment amount must be greater than zero';
  end if;
  if payment_method_value not in ('cash', 'mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer', 'external') then
    raise exception 'Payment method is not supported';
  end if;
  select * into expense_row from public.expenses
  where id = target_expense_id and store_id = target_store_id for update;
  if expense_row.id is null or expense_row.payment_status = 'voided' then
    raise exception 'Active expense was not found';
  end if;
  select coalesce(sum(payment.amount), 0) into paid_total
  from public.expense_payments payment
  where payment.expense_id = target_expense_id and payment.status = 'active';
  if round(payment_amount, 2) > expense_row.amount - paid_total then
    raise exception 'Payment exceeds the remaining expense balance';
  end if;
  insert into public.expense_payments (
    store_id, expense_id, amount, payment_method, payment_account_id, paid_at,
    reference_number, notes, created_by
  ) values (
    target_store_id, target_expense_id, round(payment_amount, 2), payment_method_value,
    payment_account_id_value, coalesce(payment_paid_at, now()),
    nullif(btrim(coalesce(payment_reference, '')), ''),
    nullif(btrim(coalesce(payment_notes, '')), ''), auth.uid()
  ) returning id into payment_id;
  paid_total := paid_total + round(payment_amount, 2);
  update public.expenses set payment_status = case
    when paid_total >= amount then 'paid' else 'partially_paid' end,
    updated_at = now()
  where id = target_expense_id;
  insert into public.financial_audit_log(store_id, branch_id, actor_user_id, action, entity_type, entity_id, after_data)
  values (target_store_id, expense_row.branch_id, auth.uid(), 'payment_recorded', 'expense_payment', payment_id,
    jsonb_build_object('expense_id', target_expense_id, 'amount', round(payment_amount, 2), 'payment_method', payment_method_value));
  return payment_id;
end;
$$;

create or replace function public.void_expense_payment(
  target_store_id uuid,
  target_payment_id uuid,
  reason_value text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  payment_row public.expense_payments%rowtype;
  expense_row public.expenses%rowtype;
  paid_total numeric;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'expense_management') then
    raise exception 'Only the shop owner can void expense payments';
  end if;
  if length(btrim(coalesce(reason_value, ''))) not between 1 and 500 then
    raise exception 'A reason is required to void a payment';
  end if;
  select * into payment_row from public.expense_payments
  where id = target_payment_id and store_id = target_store_id for update;
  if payment_row.id is null or payment_row.status <> 'active' then raise exception 'Active payment was not found'; end if;
  select * into expense_row from public.expenses where id = payment_row.expense_id for update;
  update public.expense_payments set status = 'voided', voided_at = now(), voided_by = auth.uid(),
    void_reason = btrim(reason_value) where id = target_payment_id;
  select coalesce(sum(amount), 0) into paid_total from public.expense_payments
  where expense_id = payment_row.expense_id and status = 'active';
  update public.expenses set payment_status = case
    when payment_status = 'voided' then 'voided'
    when paid_total = 0 then 'unpaid'
    when paid_total >= amount then 'paid'
    else 'partially_paid' end, updated_at = now()
  where id = payment_row.expense_id;
  insert into public.financial_audit_log(store_id, branch_id, actor_user_id, action, entity_type, entity_id, before_data, after_data)
  values (target_store_id, expense_row.branch_id, auth.uid(), 'payment_voided', 'expense_payment', target_payment_id,
    to_jsonb(payment_row), jsonb_build_object('reason', btrim(reason_value)));
end;
$$;

create or replace function public.void_expense(
  target_store_id uuid,
  target_expense_id uuid,
  reason_value text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare expense_row public.expenses%rowtype;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'expense_management') then
    raise exception 'Only the shop owner can void expenses';
  end if;
  if length(btrim(coalesce(reason_value, ''))) not between 1 and 500 then
    raise exception 'A reason is required to void an expense';
  end if;
  select * into expense_row from public.expenses
  where id = target_expense_id and store_id = target_store_id for update;
  if expense_row.id is null or expense_row.payment_status = 'voided' then raise exception 'Active expense was not found'; end if;
  if exists (select 1 from public.expense_payments where expense_id = target_expense_id and status = 'active') then
    raise exception 'Void or correct its payment records before voiding this expense';
  end if;
  update public.expenses set payment_status = 'voided', voided_at = now(), voided_by = auth.uid(),
    void_reason = btrim(reason_value), updated_at = now() where id = target_expense_id;
  insert into public.financial_audit_log(store_id, branch_id, actor_user_id, action, entity_type, entity_id, before_data, after_data)
  values (target_store_id, expense_row.branch_id, auth.uid(), 'voided', 'expense', target_expense_id,
    to_jsonb(expense_row), jsonb_build_object('reason', btrim(reason_value)));
end;
$$;

create or replace function public.get_store_financial_settings(target_store_id uuid)
returns table (currency text, premises_type text)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then raise exception 'Store settings access denied'; end if;
  return query select store.currency, store.premises_type from public.stores store where store.id = target_store_id;
end;
$$;

create or replace function public.update_store_financial_settings(target_store_id uuid, premises_value text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare old_value text;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'expense_management') then raise exception 'Only the owner can update financial settings'; end if;
  if premises_value not in ('owned', 'rented', 'provided') then raise exception 'Premises type is invalid'; end if;
  select premises_type into old_value from public.stores where id = target_store_id for update;
  if premises_value <> 'rented' and exists (
    select 1 from public.expenses expense join public.expense_categories category on category.id = expense.category_id
    where expense.store_id = target_store_id and expense.payment_status <> 'voided' and lower(category.name) = 'rent'
  ) then raise exception 'Resolve active rent expenses before changing premises away from rented'; end if;
  update public.stores set premises_type = premises_value, updated_at = now() where id = target_store_id;
  insert into public.financial_audit_log(store_id, actor_user_id, action, entity_type, entity_id, before_data, after_data)
  values (target_store_id, auth.uid(), 'premises_updated', 'store', target_store_id,
    jsonb_build_object('premises_type', old_value), jsonb_build_object('premises_type', premises_value));
end;
$$;

create or replace function app.next_recurring_expense_date(current_date_value date, frequency_value text)
returns date
language sql
immutable
as $$
  select case frequency_value
    when 'weekly' then current_date_value + 7
    when 'monthly' then (current_date_value + interval '1 month')::date
    when 'quarterly' then (current_date_value + interval '3 months')::date
    when 'yearly' then (current_date_value + interval '1 year')::date
    else null
  end;
$$;

create or replace function public.list_recurring_expense_templates(target_store_id uuid)
returns table (
  id uuid, store_id uuid, branch_id uuid, branch_name text, category_id uuid,
  category_name text, title text, amount numeric, currency text, frequency text,
  start_date date, end_date date, next_generation_date date, is_active boolean
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'expense_management') then raise exception 'Owner access is required'; end if;
  return query select template.id, template.store_id, template.branch_id, branch.name,
    template.category_id, category.name, template.title, template.amount, template.currency,
    template.frequency, template.start_date, template.end_date, template.next_generation_date, template.is_active
  from public.recurring_expense_templates template
  join public.expense_categories category on category.id = template.category_id
  left join public.branches branch on branch.id = template.branch_id
  where template.store_id = target_store_id
  order by template.is_active desc, template.next_generation_date;
end;
$$;

create or replace function public.save_recurring_expense_template(
  target_store_id uuid,
  target_template_id uuid,
  target_branch_id uuid,
  target_category_id uuid,
  template_title text,
  template_description text,
  template_amount numeric,
  frequency_value text,
  template_start_date date,
  template_end_date date,
  template_is_active boolean
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  saved_id uuid;
  currency_value text;
  premises_value text;
  category_name text;
  next_date date;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'expense_management') then raise exception 'Only the owner can manage recurring expenses'; end if;
  if length(btrim(coalesce(template_title, ''))) not between 1 and 180
    or template_amount is null or template_amount <= 0
    or frequency_value not in ('weekly', 'monthly', 'quarterly', 'yearly')
    or template_start_date is null or (template_end_date is not null and template_end_date < template_start_date) then
    raise exception 'Recurring expense details are invalid';
  end if;
  if target_branch_id is not null and not exists (select 1 from public.branches where id = target_branch_id and store_id = target_store_id) then
    raise exception 'Expense branch does not belong to this shop';
  end if;
  select store.currency, store.premises_type, category.name
  into currency_value, premises_value, category_name
  from public.stores store join public.expense_categories category on category.store_id = store.id
  where store.id = target_store_id and category.id = target_category_id and category.is_active;
  if category_name is null then raise exception 'Select an active expense category'; end if;
  if lower(btrim(category_name)) = 'rent' and premises_value <> 'rented' then raise exception 'Rent templates require rented premises'; end if;

  if target_template_id is null then
    next_date := template_start_date;
    insert into public.recurring_expense_templates(
      store_id, branch_id, category_id, title, description, amount, currency, frequency,
      start_date, end_date, next_generation_date, is_active, created_by
    ) values (
      target_store_id, target_branch_id, target_category_id, btrim(template_title),
      nullif(btrim(coalesce(template_description, '')), ''), round(template_amount, 2), currency_value,
      frequency_value, template_start_date, template_end_date, next_date, coalesce(template_is_active, true), auth.uid()
    ) returning id into saved_id;
    insert into public.financial_audit_log(store_id, branch_id, actor_user_id, action, entity_type, entity_id, after_data)
    values (target_store_id, target_branch_id, auth.uid(), 'created', 'recurring_expense_template', saved_id,
      jsonb_build_object('title', btrim(template_title), 'amount', round(template_amount, 2), 'frequency', frequency_value));
  else
    update public.recurring_expense_templates set
      branch_id = target_branch_id, category_id = target_category_id, title = btrim(template_title),
      description = nullif(btrim(coalesce(template_description, '')), ''), amount = round(template_amount, 2),
      currency = currency_value, frequency = frequency_value, start_date = template_start_date,
      end_date = template_end_date, is_active = coalesce(template_is_active, true), updated_at = now()
    where id = target_template_id and store_id = target_store_id returning id into saved_id;
    if saved_id is null then raise exception 'Recurring expense template was not found'; end if;
    insert into public.financial_audit_log(store_id, branch_id, actor_user_id, action, entity_type, entity_id, after_data)
    values (target_store_id, target_branch_id, auth.uid(), 'updated', 'recurring_expense_template', saved_id,
      jsonb_build_object('title', btrim(template_title), 'amount', round(template_amount, 2), 'frequency', frequency_value));
  end if;
  return saved_id;
end;
$$;

create or replace function public.generate_recurring_expenses(target_store_id uuid, through_date date)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  template public.recurring_expense_templates%rowtype;
  generated_count integer := 0;
  generated_date date;
  currency_value text;
  new_expense_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'expense_management') then raise exception 'Only the owner can generate recurring expenses'; end if;
  if through_date is null then raise exception 'Generation date is required'; end if;
  select currency into currency_value from public.stores where id = target_store_id;
  for template in
    select * from public.recurring_expense_templates
    where store_id = target_store_id and is_active and next_generation_date <= through_date
    order by next_generation_date for update
  loop
    generated_date := template.next_generation_date;
    while generated_date <= through_date and (template.end_date is null or generated_date <= template.end_date) loop
      insert into public.expenses(
        store_id, branch_id, category_id, title, description, amount, currency,
        incurred_on, accounting_period, due_date, payment_status, recurring_template_id,
        recurrence_date, created_by
      ) values (
        target_store_id, template.branch_id, template.category_id, template.title,
        template.description, template.amount, template.currency, generated_date,
        date_trunc('month', generated_date)::date, generated_date, 'unpaid', template.id,
        generated_date, auth.uid()
      ) on conflict (recurring_template_id, recurrence_date) where recurring_template_id is not null do nothing
      returning id into new_expense_id;
      if new_expense_id is not null then
        generated_count := generated_count + 1;
        insert into public.financial_audit_log(store_id, branch_id, actor_user_id, action, entity_type, entity_id, after_data)
        values (target_store_id, template.branch_id, auth.uid(), 'generated', 'expense', new_expense_id,
          jsonb_build_object('template_id', template.id, 'incurred_on', generated_date));
      end if;
      new_expense_id := null;
      generated_date := app.next_recurring_expense_date(generated_date, template.frequency);
    end loop;
    update public.recurring_expense_templates set
      next_generation_date = generated_date,
      is_active = is_active and (end_date is null or generated_date <= end_date),
      updated_at = now()
    where id = template.id;
  end loop;
  return generated_count;
end;
$$;

create or replace function public.get_financial_profit_loss(
  target_store_id uuid,
  start_date date,
  end_date date,
  target_branch_id uuid default null
)
returns table (
  currency text, report_start_date date, report_end_date date, branch_id uuid,
  net_sales_revenue numeric, cost_of_goods_sold numeric, gross_profit numeric,
  gross_margin numeric, operating_expenses numeric, operating_profit numeric,
  other_income numeric, other_expenses numeric, net_profit_before_tax numeric,
  net_profit_margin numeric, outstanding_expenses numeric, actual_cash_payments numeric,
  unallocated_business_wide_expenses numeric, legacy_operating_expenses numeric,
  transaction_count bigint, generated_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  currency_value text;
  revenue_value numeric := 0;
  cogs_value numeric := 0;
  legacy_value numeric := 0;
  operating_value numeric := 0;
  income_value numeric := 0;
  other_expense_value numeric := 0;
  outstanding_value numeric := 0;
  cash_value numeric := 0;
  unallocated_value numeric := 0;
  transaction_count_value bigint := 0;
  gross_value numeric := 0;
  operating_profit_value numeric := 0;
  net_value numeric := 0;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'profit_loss_reports') then
    raise exception 'Owner access to Profit & Loss is required';
  end if;
  if start_date is null or end_date is null or start_date > end_date then raise exception 'Profit & Loss date range is invalid'; end if;
  if target_branch_id is not null and not exists (
    select 1 from public.branches branch where branch.id = target_branch_id and branch.store_id = target_store_id
  ) then raise exception 'Report branch does not belong to this shop'; end if;
  select store.currency into currency_value from public.stores store where store.id = target_store_id;

  select coalesce(sum(transaction_row.subtotal - transaction_row.discount), 0), count(*)
  into revenue_value, transaction_count_value
  from public.transactions transaction_row
  where transaction_row.store_id = target_store_id
    and transaction_row.status = 'completed'
    and (transaction_row.created_at at time zone 'Asia/Yangon')::date between start_date and end_date
    and (target_branch_id is null or transaction_row.branch_id = target_branch_id);

  select coalesce(sum(item.line_cost), 0) into cogs_value
  from public.transaction_items item
  join public.transactions transaction_row on transaction_row.id = item.transaction_id
  where transaction_row.store_id = target_store_id and transaction_row.status = 'completed'
    and (transaction_row.created_at at time zone 'Asia/Yangon')::date between start_date and end_date
    and (target_branch_id is null or transaction_row.branch_id = target_branch_id);

  select coalesce(sum(expense.amount) filter (where category.category_type = 'operating_expense'), 0),
    coalesce(sum(expense.amount) filter (where category.category_type = 'other_income'), 0),
    coalesce(sum(expense.amount) filter (where category.category_type = 'other_expense'), 0),
    coalesce(sum(expense.amount - coalesce(paid.paid_amount, 0)) filter (where category.category_type <> 'other_income'), 0),
    coalesce(sum(expense.amount) filter (where expense.branch_id is null and category.category_type = 'operating_expense'), 0)
  into operating_value, income_value, other_expense_value, outstanding_value, unallocated_value
  from public.expenses expense
  join public.expense_categories category on category.id = expense.category_id
  left join lateral (
    select sum(payment.amount) as paid_amount from public.expense_payments payment
    where payment.expense_id = expense.id and payment.status = 'active'
  ) paid on true
  where expense.store_id = target_store_id and expense.payment_status <> 'voided'
    and expense.incurred_on between start_date and end_date
    and (target_branch_id is null or expense.branch_id = target_branch_id or expense.branch_id is null);

  if target_branch_id is not null then
    select coalesce(sum(expense.amount), 0) into unallocated_value
    from public.expenses expense join public.expense_categories category on category.id = expense.category_id
    where expense.store_id = target_store_id and expense.branch_id is null
      and category.category_type = 'operating_expense' and expense.payment_status <> 'voided'
      and expense.incurred_on between start_date and end_date;
    select coalesce(sum(expense.amount), 0) into operating_value
    from public.expenses expense join public.expense_categories category on category.id = expense.category_id
    where expense.store_id = target_store_id and expense.branch_id = target_branch_id
      and category.category_type = 'operating_expense' and expense.payment_status <> 'voided'
      and expense.incurred_on between start_date and end_date;
    select coalesce(sum(expense.amount), 0) into income_value
    from public.expenses expense join public.expense_categories category on category.id = expense.category_id
    where expense.store_id = target_store_id and expense.branch_id = target_branch_id
      and category.category_type = 'other_income' and expense.payment_status <> 'voided'
      and expense.incurred_on between start_date and end_date;
    select coalesce(sum(expense.amount), 0) into other_expense_value
    from public.expenses expense join public.expense_categories category on category.id = expense.category_id
    where expense.store_id = target_store_id and expense.branch_id = target_branch_id
      and category.category_type = 'other_expense' and expense.payment_status <> 'voided'
      and expense.incurred_on between start_date and end_date;
    select coalesce(sum(expense.amount - coalesce(paid.paid_amount, 0)), 0) into outstanding_value
    from public.expenses expense join public.expense_categories category on category.id = expense.category_id
    left join lateral (
      select sum(payment.amount) as paid_amount from public.expense_payments payment
      where payment.expense_id = expense.id and payment.status = 'active'
    ) paid on true
    where expense.store_id = target_store_id and expense.branch_id = target_branch_id
      and category.category_type <> 'other_income' and expense.payment_status <> 'voided'
      and expense.incurred_on between start_date and end_date;
  end if;

  select coalesce(sum(expense.amount), 0) into legacy_value
  from public.operating_expenses expense
  where expense.store_id = target_store_id and expense.status = 'active'
    and expense.expense_date between start_date and end_date
    and (target_branch_id is null or expense.branch_id = target_branch_id);
  operating_value := operating_value + legacy_value;

  select coalesce(sum(payment.amount), 0) into cash_value
  from public.expense_payments payment
  join public.expenses expense on expense.id = payment.expense_id
  where payment.store_id = target_store_id and payment.status = 'active'
    and expense.payment_status <> 'voided'
    and (payment.paid_at at time zone 'Asia/Yangon')::date between start_date and end_date
    and (target_branch_id is null or expense.branch_id = target_branch_id);
  select cash_value + coalesce(sum(expense.amount), 0) into cash_value
  from public.operating_expenses expense
  where expense.store_id = target_store_id and expense.status = 'active'
    and expense.expense_date between start_date and end_date
    and (target_branch_id is null or expense.branch_id = target_branch_id);

  gross_value := revenue_value - cogs_value;
  operating_profit_value := gross_value - operating_value;
  net_value := operating_profit_value + income_value - other_expense_value;
  return query select currency_value, start_date, end_date, target_branch_id,
    revenue_value, cogs_value, gross_value,
    case when revenue_value > 0 then gross_value / revenue_value * 100 else 0 end,
    operating_value, operating_profit_value, income_value, other_expense_value, net_value,
    case when revenue_value > 0 then net_value / revenue_value * 100 else 0 end,
    greatest(outstanding_value, 0), cash_value, unallocated_value, legacy_value,
    transaction_count_value, now();
end;
$$;

create or replace function public.list_financial_audit(target_store_id uuid, result_limit integer default 100)
returns table (
  id uuid, branch_id uuid, actor_user_id uuid, action text, entity_type text,
  entity_id uuid, before_data jsonb, after_data jsonb, created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'expense_management') then raise exception 'Owner access to financial history is required'; end if;
  return query select audit.id, audit.branch_id, audit.actor_user_id, audit.action,
    audit.entity_type, audit.entity_id, audit.before_data, audit.after_data, audit.created_at
  from public.financial_audit_log audit where audit.store_id = target_store_id
  order by audit.created_at desc limit greatest(1, least(coalesce(result_limit, 100), 500));
end;
$$;

revoke all on function app.assert_expense_scope() from public, anon, authenticated;
revoke all on function app.assert_expense_payment_scope() from public, anon, authenticated;
revoke all on function app.seed_expense_categories(uuid) from public, anon, authenticated;
revoke all on function app.next_recurring_expense_date(date, text) from public, anon, authenticated;
revoke all on function public.list_expense_categories(uuid) from public, anon, authenticated;
revoke all on function public.save_expense_category(uuid, uuid, text, text, text, boolean) from public, anon, authenticated;
revoke all on function public.list_expenses(uuid, uuid, date, date, uuid, boolean) from public, anon, authenticated;
revoke all on function public.save_expense(uuid, uuid, uuid, uuid, text, text, numeric, date, date, text, text, text) from public, anon, authenticated;
revoke all on function public.record_expense_payment(uuid, uuid, numeric, text, uuid, timestamptz, text, text) from public, anon, authenticated;
revoke all on function public.void_expense_payment(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.void_expense(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.get_store_financial_settings(uuid) from public, anon, authenticated;
revoke all on function public.update_store_financial_settings(uuid, text) from public, anon, authenticated;
revoke all on function public.list_recurring_expense_templates(uuid) from public, anon, authenticated;
revoke all on function public.save_recurring_expense_template(uuid, uuid, uuid, uuid, text, text, numeric, text, date, date, boolean) from public, anon, authenticated;
revoke all on function public.generate_recurring_expenses(uuid, date) from public, anon, authenticated;
revoke all on function public.get_financial_profit_loss(uuid, date, date, uuid) from public, anon, authenticated;
revoke all on function public.list_financial_audit(uuid, integer) from public, anon, authenticated;

grant execute on function public.list_expense_categories(uuid) to authenticated;
grant execute on function public.save_expense_category(uuid, uuid, text, text, text, boolean) to authenticated;
grant execute on function public.list_expenses(uuid, uuid, date, date, uuid, boolean) to authenticated;
grant execute on function public.save_expense(uuid, uuid, uuid, uuid, text, text, numeric, date, date, text, text, text) to authenticated;
grant execute on function public.record_expense_payment(uuid, uuid, numeric, text, uuid, timestamptz, text, text) to authenticated;
grant execute on function public.void_expense_payment(uuid, uuid, text) to authenticated;
grant execute on function public.void_expense(uuid, uuid, text) to authenticated;
grant execute on function public.get_store_financial_settings(uuid) to authenticated;
grant execute on function public.update_store_financial_settings(uuid, text) to authenticated;
grant execute on function public.list_recurring_expense_templates(uuid) to authenticated;
grant execute on function public.save_recurring_expense_template(uuid, uuid, uuid, uuid, text, text, numeric, text, date, date, boolean) to authenticated;
grant execute on function public.generate_recurring_expenses(uuid, date) to authenticated;
grant execute on function public.get_financial_profit_loss(uuid, date, date, uuid) to authenticated;
grant execute on function public.list_financial_audit(uuid, integer) to authenticated;

create table if not exists public.business_calculations (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  calculation_type text not null check (calculation_type in ('margin_markup', 'break_even', 'target_sales')),
  calculation_name text not null check (length(btrim(calculation_name)) between 1 and 120),
  inputs jsonb not null check (jsonb_typeof(inputs) = 'object' and pg_column_size(inputs) <= 16384),
  results jsonb not null check (jsonb_typeof(results) = 'object' and pg_column_size(results) <= 16384),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  notes text,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_business_calculations_store_created
  on public.business_calculations (store_id, created_at desc);

create table if not exists public.business_targets (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid references public.branches(id) on delete restrict,
  target_type text not null check (target_type in (
    'daily_sales', 'weekly_sales', 'monthly_revenue', 'monthly_gross_profit', 'monthly_net_profit'
  )),
  target_amount numeric(14, 2) not null check (target_amount > 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  period_start date not null,
  period_end date not null,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (period_end >= period_start),
  unique (store_id, id)
);

create unique index if not exists idx_business_targets_shared_period
  on public.business_targets (store_id, target_type, period_start, period_end) where branch_id is null;
create unique index if not exists idx_business_targets_branch_period
  on public.business_targets (store_id, branch_id, target_type, period_start, period_end) where branch_id is not null;
create index if not exists idx_business_targets_store_period
  on public.business_targets (store_id, period_start desc, period_end desc);

alter table public.business_calculations enable row level security;
alter table public.business_targets enable row level security;
revoke all on table public.business_calculations, public.business_targets from public, anon, authenticated;

create or replace function public.save_business_calculation(
  target_store_id uuid,
  calculation_type_value text,
  calculation_name_value text,
  inputs_value jsonb,
  results_value jsonb,
  notes_value text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare saved_id uuid; currency_value text;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'business_calculator') then
    raise exception 'Owner access to the business calculator is required';
  end if;
  if calculation_type_value not in ('margin_markup', 'break_even', 'target_sales')
    or length(btrim(coalesce(calculation_name_value, ''))) not between 1 and 120
    or jsonb_typeof(inputs_value) <> 'object' or jsonb_typeof(results_value) <> 'object'
    or pg_column_size(inputs_value) > 16384 or pg_column_size(results_value) > 16384 then
    raise exception 'Calculation record is invalid';
  end if;
  select currency into currency_value from public.stores where id = target_store_id;
  if currency_value is null then raise exception 'Shop was not found'; end if;
  insert into public.business_calculations(
    store_id, calculation_type, calculation_name, inputs, results, currency, notes, created_by
  ) values (
    target_store_id, calculation_type_value, btrim(calculation_name_value), inputs_value,
    results_value, currency_value, nullif(btrim(coalesce(notes_value, '')), ''), auth.uid()
  ) returning id into saved_id;
  return saved_id;
end;
$$;

create or replace function public.list_business_calculations(target_store_id uuid, result_limit integer default 50)
returns table (
  id uuid, store_id uuid, calculation_type text, calculation_name text,
  inputs jsonb, results jsonb, currency text, notes text, created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'business_calculator') then
    raise exception 'Owner access to calculation history is required';
  end if;
  return query select calculation.id, calculation.store_id, calculation.calculation_type,
    calculation.calculation_name, calculation.inputs, calculation.results, calculation.currency,
    calculation.notes, calculation.created_at
  from public.business_calculations calculation
  where calculation.store_id = target_store_id
  order by calculation.created_at desc
  limit greatest(1, least(coalesce(result_limit, 50), 200));
end;
$$;

create or replace function public.save_business_target(
  target_store_id uuid,
  target_branch_id uuid,
  target_type_value text,
  target_amount_value numeric,
  period_start_value date,
  period_end_value date
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare saved_id uuid; currency_value text;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'business_targets') then
    raise exception 'Owner access to business targets is required';
  end if;
  if target_type_value not in ('daily_sales', 'weekly_sales', 'monthly_revenue', 'monthly_gross_profit', 'monthly_net_profit')
    or target_amount_value is null or target_amount_value <= 0
    or period_start_value is null or period_end_value is null or period_end_value < period_start_value then
    raise exception 'Target details are invalid';
  end if;
  if target_type_value = 'daily_sales' and period_end_value <> period_start_value then
    raise exception 'Daily targets must cover exactly one day';
  end if;
  if target_type_value = 'weekly_sales' and period_end_value <> period_start_value + 6 then
    raise exception 'Weekly targets must cover exactly seven days';
  end if;
  if target_type_value in ('monthly_revenue', 'monthly_gross_profit', 'monthly_net_profit')
    and (date_trunc('month', period_start_value)::date <> period_start_value
      or (date_trunc('month', period_end_value) + interval '1 month - 1 day')::date <> period_end_value
      or date_trunc('month', period_start_value) <> date_trunc('month', period_end_value)) then
    raise exception 'Monthly targets must cover one complete calendar month';
  end if;
  if target_branch_id is not null and not exists (
    select 1 from public.branches branch where branch.id = target_branch_id and branch.store_id = target_store_id
  ) then raise exception 'Target branch does not belong to this shop'; end if;
  select currency into currency_value from public.stores where id = target_store_id;
  if currency_value is null then raise exception 'Shop was not found'; end if;

  if target_branch_id is null then
    insert into public.business_targets(
      store_id, branch_id, target_type, target_amount, currency, period_start, period_end, created_by
    ) values (
      target_store_id, null, target_type_value, round(target_amount_value, 2), currency_value,
      period_start_value, period_end_value, auth.uid()
    ) on conflict (store_id, target_type, period_start, period_end) where branch_id is null
    do update set target_amount = excluded.target_amount, updated_at = now()
    returning id into saved_id;
  else
    insert into public.business_targets(
      store_id, branch_id, target_type, target_amount, currency, period_start, period_end, created_by
    ) values (
      target_store_id, target_branch_id, target_type_value, round(target_amount_value, 2), currency_value,
      period_start_value, period_end_value, auth.uid()
    ) on conflict (store_id, branch_id, target_type, period_start, period_end) where branch_id is not null
    do update set target_amount = excluded.target_amount, updated_at = now()
    returning id into saved_id;
  end if;
  return saved_id;
end;
$$;

create or replace function public.list_business_targets(target_store_id uuid, target_branch_id uuid default null)
returns table (
  id uuid, store_id uuid, branch_id uuid, branch_name text, target_type text,
  target_amount numeric, currency text, period_start date, period_end date,
  achieved_amount numeric, progress_percent numeric, created_at timestamptz, updated_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare target_row public.business_targets%rowtype; actual_value numeric; business_today date := (now() at time zone 'Asia/Yangon')::date;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not app.store_has_module(target_store_id, 'business_targets')
    or not app.store_has_module(target_store_id, 'profit_loss_reports') then
    raise exception 'Owner access to business targets and reports is required';
  end if;
  if target_branch_id is not null and not exists (
    select 1 from public.branches branch where branch.id = target_branch_id and branch.store_id = target_store_id
  ) then raise exception 'Target branch does not belong to this shop'; end if;

  for target_row in
    select target.* from public.business_targets target
    where target.store_id = target_store_id and (target_branch_id is null or target.branch_id = target_branch_id)
    order by target.period_start desc, target.created_at desc
  loop
    actual_value := 0;
    if target_row.period_start <= business_today then
      select case target_row.target_type
        when 'monthly_gross_profit' then report.gross_profit
        when 'monthly_net_profit' then report.net_profit_before_tax
        else report.net_sales_revenue
      end into actual_value
      from public.get_financial_profit_loss(
        target_store_id, target_row.period_start, least(target_row.period_end, business_today), target_row.branch_id
      ) report;
    end if;
    return query select target_row.id, target_row.store_id, target_row.branch_id, branch.name,
      target_row.target_type, target_row.target_amount, target_row.currency, target_row.period_start,
      target_row.period_end, coalesce(actual_value, 0),
      case when target_row.target_amount > 0 then round(coalesce(actual_value, 0) / target_row.target_amount * 100, 1) else 0 end,
      target_row.created_at, target_row.updated_at
    from public.branches branch where branch.id = target_row.branch_id;
    if target_row.branch_id is null then
      return query select target_row.id, target_row.store_id, null::uuid, null::text,
        target_row.target_type, target_row.target_amount, target_row.currency, target_row.period_start,
        target_row.period_end, coalesce(actual_value, 0),
        case when target_row.target_amount > 0 then round(coalesce(actual_value, 0) / target_row.target_amount * 100, 1) else 0 end,
        target_row.created_at, target_row.updated_at;
    end if;
  end loop;
end;
$$;

revoke all on function public.save_business_calculation(uuid, text, text, jsonb, jsonb, text) from public, anon, authenticated;
revoke all on function public.list_business_calculations(uuid, integer) from public, anon, authenticated;
revoke all on function public.save_business_target(uuid, uuid, text, numeric, date, date) from public, anon, authenticated;
revoke all on function public.list_business_targets(uuid, uuid) from public, anon, authenticated;
grant execute on function public.save_business_calculation(uuid, text, text, jsonb, jsonb, text) to authenticated;
grant execute on function public.list_business_calculations(uuid, integer) to authenticated;
grant execute on function public.save_business_target(uuid, uuid, text, numeric, date, date) to authenticated;
grant execute on function public.list_business_targets(uuid, uuid) to authenticated;
