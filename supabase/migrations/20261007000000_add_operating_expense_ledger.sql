-- Owner-only operating expenses for Myanmar SME reporting.
--
-- Sales and inventory are not enough to calculate a shop's real net profit.
-- This ledger records rent, payroll, utilities, transport, supplies, fees, and
-- other operating costs without exposing another shop's financial data. Rows
-- are voided for corrections so the audit history is never silently edited.

create table if not exists public.operating_expenses (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid not null references public.branches(id) on delete restrict,
  expense_date date not null,
  category text not null check (category in (
    'rent', 'staff', 'utilities', 'transport', 'supplies',
    'marketing', 'repairs', 'tax_fees', 'other'
  )),
  description text not null check (length(btrim(description)) between 1 and 240),
  amount numeric(14, 2) not null check (amount > 0),
  payment_method text not null check (payment_method in (
    'cash', 'mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay',
    'bank_transfer', 'external'
  )),
  payment_account_id uuid references public.store_payment_accounts(id) on delete restrict,
  reference text,
  note text,
  status text not null default 'active' check (status in ('active', 'voided')),
  recorded_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  voided_by uuid references auth.users(id) on delete set null,
  voided_at timestamptz,
  void_reason text,
  constraint operating_expenses_void_fields_check check (
    (status = 'active' and voided_at is null and voided_by is null and void_reason is null)
    or (status = 'voided' and voided_at is not null and voided_by is not null and length(btrim(coalesce(void_reason, ''))) > 0)
  )
);

create index if not exists idx_operating_expenses_store_date
  on public.operating_expenses (store_id, expense_date desc, created_at desc);

create index if not exists idx_operating_expenses_branch_date
  on public.operating_expenses (store_id, branch_id, expense_date desc, status);

create or replace function app.assert_operating_expense_scope()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  branch_store_id uuid;
  account_store_id uuid;
  account_branch_id uuid;
  account_method text;
begin
  select branch_row.store_id
  into branch_store_id
  from public.branches branch_row
  where branch_row.id = new.branch_id
    and branch_row.is_active = true;

  if branch_store_id is null or branch_store_id <> new.store_id then
    raise exception 'Expense branch does not belong to this shop';
  end if;

  if new.payment_method in ('mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer') then
    if new.payment_account_id is null then
      raise exception 'A merchant payment account is required for digital expenses';
    end if;

    select account.store_id, account.branch_id, account.method
    into account_store_id, account_branch_id, account_method
    from public.store_payment_accounts account
    where account.id = new.payment_account_id
      and account.is_active = true;

    if account_store_id is null
      or account_store_id <> new.store_id
      or (account_branch_id is not null and account_branch_id <> new.branch_id)
      or account_method <> new.payment_method then
      raise exception 'Expense payment account does not belong to this shop branch or method';
    end if;
  elsif new.payment_account_id is not null then
    raise exception 'Cash and external expenses cannot use a merchant payment account';
  end if;

  return new;
end;
$$;

drop trigger if exists assert_operating_expense_scope on public.operating_expenses;
create trigger assert_operating_expense_scope
before insert or update of store_id, branch_id, payment_method, payment_account_id
on public.operating_expenses
for each row
execute function app.assert_operating_expense_scope();

alter table public.operating_expenses enable row level security;
revoke all on table public.operating_expenses from public, anon, authenticated;

create or replace function public.list_store_operating_expenses(
  target_store_id uuid,
  target_branch_id uuid default null,
  start_date date default null,
  end_date date default null
)
returns table (
  id uuid,
  store_id uuid,
  branch_id uuid,
  branch_name text,
  expense_date date,
  category text,
  description text,
  amount numeric,
  payment_method text,
  payment_account_id uuid,
  payment_account_label text,
  reference text,
  note text,
  status text,
  created_at timestamptz,
  recorded_by uuid,
  voided_at timestamptz,
  void_reason text
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Operating expense access denied';
  end if;
  if start_date is not null and end_date is not null and start_date > end_date then
    raise exception 'Expense date range is invalid';
  end if;
  if target_branch_id is not null and not exists (
    select 1
    from public.branches branch_row
    where branch_row.id = target_branch_id
      and branch_row.store_id = target_store_id
  ) then
    raise exception 'Expense branch does not belong to this shop';
  end if;

  return query
  select
    expense.id,
    expense.store_id,
    expense.branch_id,
    branch_row.name,
    expense.expense_date,
    expense.category,
    expense.description,
    expense.amount,
    expense.payment_method,
    expense.payment_account_id,
    account.label,
    expense.reference,
    expense.note,
    expense.status,
    expense.created_at,
    expense.recorded_by,
    expense.voided_at,
    expense.void_reason
  from public.operating_expenses expense
  join public.branches branch_row on branch_row.id = expense.branch_id
  left join public.store_payment_accounts account on account.id = expense.payment_account_id
  where expense.store_id = target_store_id
    and (target_branch_id is null or expense.branch_id = target_branch_id)
    and (start_date is null or expense.expense_date >= start_date)
    and (end_date is null or expense.expense_date <= end_date)
  order by expense.expense_date desc, expense.created_at desc;
end;
$$;

create or replace function public.record_store_operating_expense(
  target_store_id uuid,
  target_branch_id uuid,
  expense_date_value date,
  expense_category text,
  expense_description text,
  expense_amount numeric,
  expense_payment_method text,
  expense_payment_account_id uuid default null,
  expense_reference text default null,
  expense_note text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  resolved_branch_id uuid;
  normalized_category text := lower(btrim(coalesce(expense_category, '')));
  normalized_description text := btrim(coalesce(expense_description, ''));
  normalized_method text := lower(btrim(coalesce(expense_payment_method, '')));
  normalized_reference text := nullif(btrim(coalesce(expense_reference, '')), '');
  normalized_note text := nullif(btrim(coalesce(expense_note, '')), '');
  saved_expense_id uuid;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can record operating expenses';
  end if;
  if expense_date_value is null then
    raise exception 'Expense date is required';
  end if;
  if normalized_category not in ('rent', 'staff', 'utilities', 'transport', 'supplies', 'marketing', 'repairs', 'tax_fees', 'other') then
    raise exception 'Expense category is not supported';
  end if;
  if length(normalized_description) < 1 or length(normalized_description) > 240 then
    raise exception 'Expense description must be between 1 and 240 characters';
  end if;
  if expense_amount is null or expense_amount <= 0 or expense_amount > 999999999999.99 then
    raise exception 'Expense amount must be greater than zero and within the supported range';
  end if;
  if normalized_method not in ('cash', 'mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer', 'external') then
    raise exception 'Expense payment method is not supported';
  end if;
  if normalized_reference is not null and length(normalized_reference) > 180 then
    raise exception 'Expense reference must be 180 characters or fewer';
  end if;
  if normalized_note is not null and length(normalized_note) > 500 then
    raise exception 'Expense note must be 500 characters or fewer';
  end if;

  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);

  insert into public.operating_expenses (
    store_id,
    branch_id,
    expense_date,
    category,
    description,
    amount,
    payment_method,
    payment_account_id,
    reference,
    note,
    recorded_by
  )
  values (
    target_store_id,
    resolved_branch_id,
    expense_date_value,
    normalized_category,
    normalized_description,
    round(expense_amount, 2),
    normalized_method,
    expense_payment_account_id,
    normalized_reference,
    normalized_note,
    auth.uid()
  )
  returning id into saved_expense_id;

  return saved_expense_id;
end;
$$;

create or replace function public.void_store_operating_expense(
  target_store_id uuid,
  target_expense_id uuid,
  void_reason_value text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  normalized_reason text := btrim(coalesce(void_reason_value, ''));
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can void operating expenses';
  end if;
  if length(normalized_reason) < 1 or length(normalized_reason) > 500 then
    raise exception 'A void reason between 1 and 500 characters is required';
  end if;

  update public.operating_expenses
  set
    status = 'voided',
    voided_by = auth.uid(),
    voided_at = now(),
    void_reason = normalized_reason
  where id = target_expense_id
    and store_id = target_store_id
    and status = 'active';

  if not found then
    raise exception 'Active operating expense was not found in this shop';
  end if;
end;
$$;

-- Digital wallet closeout must account for owner-recorded expenses paid from
-- that same merchant account on the same Myanmar business date.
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
  ), sales_by_account as (
    select payment_row.payment_account_id as account_id, coalesce(sum(payment_row.amount), 0)::numeric as amount
    from public.payments payment_row
    join public.transactions transaction_row
      on transaction_row.id = payment_row.transaction_id
      and transaction_row.store_id = target_store_id
      and transaction_row.branch_id = resolved_branch_id
      and transaction_row.status = 'completed'
      and (transaction_row.created_at at time zone 'Asia/Yangon')::date = target_business_date
    where payment_row.store_id = target_store_id
      and payment_row.status = 'completed'
      and payment_row.payment_account_id is not null
    group by payment_row.payment_account_id
  ), expenses_by_account as (
    select expense.payment_account_id as account_id, coalesce(sum(expense.amount), 0)::numeric as amount
    from public.operating_expenses expense
    where expense.store_id = target_store_id
      and expense.branch_id = resolved_branch_id
      and expense.expense_date = target_business_date
      and expense.status = 'active'
      and expense.payment_account_id is not null
    group by expense.payment_account_id
  ), expected_by_account as (
    select
      account.id as account_id,
      coalesce(sales.amount, 0) - coalesce(expenses.amount, 0) as expected_amount
    from account_scope account
    left join sales_by_account sales on sales.account_id = account.id
    left join expenses_by_account expenses on expenses.account_id = account.id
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

revoke all on function app.assert_operating_expense_scope() from public, anon, authenticated;
revoke all on function public.list_store_operating_expenses(uuid, uuid, date, date) from public;
revoke all on function public.record_store_operating_expense(uuid, uuid, date, text, text, numeric, text, uuid, text, text) from public;
revoke all on function public.void_store_operating_expense(uuid, uuid, text) from public;
revoke all on function public.get_wallet_reconciliation(uuid, uuid, date) from public;

grant execute on function public.list_store_operating_expenses(uuid, uuid, date, date) to authenticated;
grant execute on function public.record_store_operating_expense(uuid, uuid, date, text, text, numeric, text, uuid, text, text) to authenticated;
grant execute on function public.void_store_operating_expense(uuid, uuid, text) to authenticated;
grant execute on function public.get_wallet_reconciliation(uuid, uuid, date) to authenticated;
