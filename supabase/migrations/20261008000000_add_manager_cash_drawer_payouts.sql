-- Manager-approved cash payouts belong in both the operating-expense ledger
-- and the active cash-shift balance. A cashier cannot use this path: it is
-- bound to an authenticated manager PIN session, its assigned terminal, and
-- that terminal's open shift in the current branch.

alter table public.operating_expenses
  add column if not exists cash_shift_id uuid references public.cash_shifts(id) on delete restrict,
  add column if not exists recorded_by_member_id uuid references public.store_members(id) on delete restrict,
  add column if not exists voided_by_member_id uuid references public.store_members(id) on delete restrict;

alter table public.operating_expenses
  alter column recorded_by drop not null;

alter table public.operating_expenses
  drop constraint if exists operating_expenses_void_fields_check,
  drop constraint if exists operating_expenses_recorded_by_check,
  drop constraint if exists operating_expenses_cash_shift_source_check;

alter table public.operating_expenses
  add constraint operating_expenses_void_fields_check
    check (
      (status = 'active' and voided_at is null and voided_by is null and voided_by_member_id is null and void_reason is null)
      or (
        status = 'voided'
        and voided_at is not null
        and ((voided_by is not null) <> (voided_by_member_id is not null))
        and length(btrim(coalesce(void_reason, ''))) > 0
      )
    ),
  add constraint operating_expenses_recorded_by_check
    check ((recorded_by is not null) <> (recorded_by_member_id is not null)),
  add constraint operating_expenses_cash_shift_source_check
    check (
      (cash_shift_id is null and recorded_by_member_id is null)
      or (
        cash_shift_id is not null
        and recorded_by is null
        and recorded_by_member_id is not null
        and payment_method = 'cash'
        and payment_account_id is null
      )
    );

create index if not exists idx_operating_expenses_cash_shift
  on public.operating_expenses (cash_shift_id, status)
  where cash_shift_id is not null;

-- Extend the owner-ledger scope check with the physical-drawer rules. The
-- underlying table remains inaccessible; every write goes through an RPC.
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
  shift_store_id uuid;
  shift_branch_id uuid;
  shift_member_id uuid;
  shift_status text;
  member_store_id uuid;
  member_role text;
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

  if new.cash_shift_id is not null then
    if new.payment_method <> 'cash' or new.payment_account_id is not null then
      raise exception 'A cash-drawer payout must use cash without a merchant account';
    end if;

    select shift_row.store_id, shift_row.branch_id, shift_row.member_id, shift_row.status
    into shift_store_id, shift_branch_id, shift_member_id, shift_status
    from public.cash_shifts shift_row
    where shift_row.id = new.cash_shift_id;

    if shift_store_id is null
      or shift_store_id <> new.store_id
      or shift_branch_id <> new.branch_id
      or shift_status <> 'open' then
      raise exception 'Cash-drawer payout must belong to an open shift in this shop branch';
    end if;

    select member_row.store_id, member_row.role
    into member_store_id, member_role
    from public.store_members member_row
    where member_row.id = new.recorded_by_member_id
      and member_row.is_active = true;

    if member_store_id is null
      or member_store_id <> new.store_id
      or member_role <> 'manager'
      or shift_member_id <> new.recorded_by_member_id then
      raise exception 'Cash-drawer payout must be recorded by the manager who owns the open shift';
    end if;
  elsif new.recorded_by_member_id is not null then
    raise exception 'A terminal staff identity requires an open cash shift payout';
  end if;

  return new;
end;
$$;

drop trigger if exists assert_operating_expense_scope on public.operating_expenses;
create trigger assert_operating_expense_scope
before insert or update of store_id, branch_id, payment_method, payment_account_id, cash_shift_id, recorded_by, recorded_by_member_id
on public.operating_expenses
for each row
execute function app.assert_operating_expense_scope();

-- Keep owner reports informed about the source of each expense without
-- exposing any raw ledger table to browser clients.
drop function if exists public.list_store_operating_expenses(uuid, uuid, date, date);

create function public.list_store_operating_expenses(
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
  cash_shift_id uuid,
  reference text,
  note text,
  status text,
  created_at timestamptz,
  recorded_by uuid,
  recorded_by_member_id uuid,
  voided_at timestamptz,
  voided_by_member_id uuid,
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
    expense.cash_shift_id,
    expense.reference,
    expense.note,
    expense.status,
    expense.created_at,
    expense.recorded_by,
    expense.recorded_by_member_id,
    expense.voided_at,
    expense.voided_by_member_id,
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

-- Record an accountable manager payout. The business date comes from Yangon
-- time so a late-night terminal never posts to the wrong shop day.
create or replace function public.record_terminal_cash_drawer_expense(
  target_store_id uuid,
  terminal_token text,
  expense_category text,
  expense_description text,
  expense_amount numeric,
  expense_reference text default null,
  expense_note text default null
)
returns table (
  expense_id uuid,
  expected_cash numeric
)
language plpgsql
security definer
set search_path = public
as $$
declare
  manager_identity record;
  active_shift public.cash_shifts%rowtype;
  normalized_category text := lower(btrim(coalesce(expense_category, '')));
  normalized_description text := btrim(coalesce(expense_description, ''));
  normalized_reference text := nullif(btrim(coalesce(expense_reference, '')), '');
  normalized_note text := nullif(btrim(coalesce(expense_note, '')), '');
  saved_expense_id uuid;
begin
  if target_store_id is null then
    raise exception 'Shop is required';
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
  if normalized_reference is not null and length(normalized_reference) > 180 then
    raise exception 'Expense reference must be 180 characters or fewer';
  end if;
  if normalized_note is not null and length(normalized_note) > 500 then
    raise exception 'Expense note must be 500 characters or fewer';
  end if;

  select * into manager_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);

  if manager_identity.member_role is distinct from 'manager' then
    raise exception 'A manager PIN and open manager cash shift are required for a drawer payout';
  end if;

  select shift_row.*
  into active_shift
  from public.cash_shifts shift_row
  where shift_row.store_id = target_store_id
    and shift_row.branch_id = manager_identity.branch_id
    and shift_row.device_id = manager_identity.device_id
    and shift_row.member_id = manager_identity.member_id
    and shift_row.status = 'open'
  limit 1
  for update;

  if active_shift.id is null then
    raise exception 'A manager PIN and open manager cash shift are required for a drawer payout';
  end if;

  if round(expense_amount, 2) > round(coalesce(app.cash_shift_expected_cash(active_shift.id), active_shift.opening_float), 2) then
    raise exception 'Cash-drawer payout cannot be greater than the expected cash in this drawer';
  end if;

  insert into public.operating_expenses (
    store_id,
    branch_id,
    expense_date,
    category,
    description,
    amount,
    payment_method,
    payment_account_id,
    cash_shift_id,
    reference,
    note,
    recorded_by,
    recorded_by_member_id
  )
  values (
    target_store_id,
    manager_identity.branch_id,
    (now() at time zone 'Asia/Yangon')::date,
    normalized_category,
    normalized_description,
    round(expense_amount, 2),
    'cash',
    null,
    active_shift.id,
    normalized_reference,
    normalized_note,
    null,
    manager_identity.member_id
  )
  returning id into saved_expense_id;

  return query
  select
    saved_expense_id,
    round(coalesce(app.cash_shift_expected_cash(active_shift.id), active_shift.opening_float), 2);
end;
$$;

-- Managers can see only their own open-shift payouts. This allows an honest
-- correction before close-out without giving a terminal access to the owner
-- ledger or to another cashier's drawer activity.
create or replace function public.list_terminal_cash_drawer_expenses(
  target_store_id uuid,
  terminal_token text
)
returns table (
  id uuid,
  expense_date date,
  category text,
  description text,
  amount numeric,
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
    raise exception 'A manager PIN and open manager cash shift are required for drawer payouts';
  end if;

  select shift_row.id
  into active_shift_id
  from public.cash_shifts shift_row
  where shift_row.store_id = target_store_id
    and shift_row.branch_id = manager_identity.branch_id
    and shift_row.device_id = manager_identity.device_id
    and shift_row.member_id = manager_identity.member_id
    and shift_row.status = 'open'
  limit 1;

  if active_shift_id is null then
    raise exception 'A manager PIN and open manager cash shift are required for drawer payouts';
  end if;

  return query
  select
    expense.id,
    expense.expense_date,
    expense.category,
    expense.description,
    expense.amount,
    expense.reference,
    expense.note,
    expense.created_at
  from public.operating_expenses expense
  where expense.store_id = target_store_id
    and expense.cash_shift_id = active_shift_id
    and expense.status = 'active'
  order by expense.created_at desc;
end;
$$;

-- A terminal reversal is deliberately distinct from the owner-ledger void.
-- It requires the manager to be at the same open drawer and provides an audit
-- reason after the cash is physically returned.
create or replace function public.reverse_terminal_cash_drawer_expense(
  target_store_id uuid,
  terminal_token text,
  target_expense_id uuid,
  void_reason_value text
)
returns table (
  expense_id uuid,
  expected_cash numeric
)
language plpgsql
security definer
set search_path = public
as $$
declare
  manager_identity record;
  active_shift public.cash_shifts%rowtype;
  normalized_reason text := btrim(coalesce(void_reason_value, ''));
  reversed_expense_id uuid;
begin
  if target_store_id is null or target_expense_id is null then
    raise exception 'Shop and cash-drawer payout are required';
  end if;
  if length(normalized_reason) < 1 or length(normalized_reason) > 500 then
    raise exception 'A reversal reason between 1 and 500 characters is required';
  end if;

  select * into manager_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);

  if manager_identity.member_role is distinct from 'manager' then
    raise exception 'A manager PIN and open manager cash shift are required for a drawer payout reversal';
  end if;

  select shift_row.*
  into active_shift
  from public.cash_shifts shift_row
  where shift_row.store_id = target_store_id
    and shift_row.branch_id = manager_identity.branch_id
    and shift_row.device_id = manager_identity.device_id
    and shift_row.member_id = manager_identity.member_id
    and shift_row.status = 'open'
  limit 1
  for update;

  if active_shift.id is null then
    raise exception 'A manager PIN and open manager cash shift are required for a drawer payout reversal';
  end if;

  update public.operating_expenses expense
  set
    status = 'voided',
    voided_by = null,
    voided_by_member_id = manager_identity.member_id,
    voided_at = now(),
    void_reason = normalized_reason
  where expense.id = target_expense_id
    and expense.store_id = target_store_id
    and expense.branch_id = manager_identity.branch_id
    and expense.cash_shift_id = active_shift.id
    and expense.status = 'active'
  returning expense.id into reversed_expense_id;

  if reversed_expense_id is null then
    raise exception 'Active cash-drawer payout was not found in this manager shift';
  end if;

  return query
  select
    reversed_expense_id,
    round(coalesce(app.cash_shift_expected_cash(active_shift.id), active_shift.opening_float), 2);
end;
$$;

-- Owner ledger costs can be voided from back office. Drawer payouts cannot be
-- changed there because their physical cash movement must be reversed at the
-- manager's assigned terminal before the shift closes.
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
  target_expense record;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can void operating expenses';
  end if;
  if length(normalized_reason) < 1 or length(normalized_reason) > 500 then
    raise exception 'A void reason between 1 and 500 characters is required';
  end if;

  select expense.id, expense.cash_shift_id
  into target_expense
  from public.operating_expenses expense
  where expense.id = target_expense_id
    and expense.store_id = target_store_id
    and expense.status = 'active'
  for update of expense;

  if target_expense.id is null then
    raise exception 'Active operating expense was not found in this shop';
  end if;
  if target_expense.cash_shift_id is not null then
    raise exception 'A cash-drawer payout must be reversed from its manager terminal before the shift closes';
  end if;

  update public.operating_expenses
  set
    status = 'voided',
    voided_by = auth.uid(),
    voided_by_member_id = null,
    voided_at = now(),
    void_reason = normalized_reason
  where id = target_expense.id;
end;
$$;

-- A shift's expected cash must include cash sales and cash refunds, less every
-- active payout the manager recorded from that same drawer. Scalar subqueries
-- prevent any transaction/payment/expense join from multiplying amounts.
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
  from public.cash_shifts shift_row
  where shift_row.id = target_shift_id;
$$;

revoke all on function app.assert_operating_expense_scope() from public, anon, authenticated;
revoke all on function app.cash_shift_expected_cash(uuid) from public, anon, authenticated;
revoke all on function public.list_store_operating_expenses(uuid, uuid, date, date) from public, anon, authenticated;
revoke all on function public.record_terminal_cash_drawer_expense(uuid, text, text, text, numeric, text, text) from public, anon, authenticated;
revoke all on function public.list_terminal_cash_drawer_expenses(uuid, text) from public, anon, authenticated;
revoke all on function public.reverse_terminal_cash_drawer_expense(uuid, text, uuid, text) from public, anon, authenticated;
revoke all on function public.void_store_operating_expense(uuid, uuid, text) from public, anon, authenticated;

grant execute on function public.list_store_operating_expenses(uuid, uuid, date, date) to authenticated;
grant execute on function public.void_store_operating_expense(uuid, uuid, text) to authenticated;
grant execute on function public.record_terminal_cash_drawer_expense(uuid, text, text, text, numeric, text, text) to anon, authenticated;
grant execute on function public.list_terminal_cash_drawer_expenses(uuid, text) to anon, authenticated;
grant execute on function public.reverse_terminal_cash_drawer_expense(uuid, text, uuid, text) to anon, authenticated;
