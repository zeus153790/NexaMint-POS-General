-- U4a Myanmar moat part 1: khaata customer credit + supplier payables.
--
-- Khaata: customers gain credit_enabled / credit_limit / credit_balance.
-- The ledger is the audit truth (signed amounts, balance_after on every
-- row); credit_balance is a cached sum updated in the same transaction
-- under the customer row lock. A 'credit' payment tender at sale posts a
-- credit_sale ledger entry inside the sale transaction (wrapper below =
-- U3 body + marked U4a blocks), so stock, money and debt move atomically
-- and the existing localId idempotency prevents double-posting. Offline
-- credit sales queue like any sale and are limit-checked at sync; the
-- till checks the last known balance/limit before queueing. Partial
-- repayments (owner or terminal) are idempotent on client_entry_id;
-- cash repayments taken on a shift count into expected cash. A return
-- refunded by 'credit' reduces the khaata balance via trigger.
--
-- Supplier payables mirror the same ledger pattern: receiving on credit
-- posts a receiving_credit charge (minus any paid-now payment), partial
-- payments pay it down, aging is FIFO by due date in the UI. The payable
-- charge is queued by the frontend with a client entry id, so it syncs
-- after the stock receipt and retries never double-post.
--
-- Apply AFTER U1 20261220150000, U2 20261220160000, U3 20261220170000.
-- Frontend is tolerant pre-migration: credit tender hidden (terminal
-- customer lookup carries no credit fields), khaata/payable panels show
-- a migration note, queued payable/repayment ops stay queued.
-- Idempotent: safe to re-run.

do $$
begin
  if to_regprocedure('public.receive_stock_batch(uuid, uuid, uuid, text, text, jsonb)') is null then
    raise exception 'U4a aborted: apply U1, U2 and U3 migrations first (receive_stock_batch missing).';
  end if;
end;
$$;

-- ------------------------------------------------------------ khaata
alter table public.customers
  add column if not exists credit_enabled boolean not null default false,
  add column if not exists credit_limit numeric(14, 2) not null default 0,
  add column if not exists credit_balance numeric(14, 2) not null default 0;
alter table public.customers drop constraint if exists customers_credit_limit_check;
alter table public.customers add constraint customers_credit_limit_check check (credit_limit >= 0);

create table if not exists public.customer_credit_ledger (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  branch_id uuid references public.branches(id) on delete set null,
  customer_id uuid not null references public.customers(id) on delete restrict,
  transaction_id uuid references public.transactions(id) on delete set null,
  member_id uuid references public.store_members(id) on delete set null,
  cash_shift_id uuid references public.cash_shifts(id) on delete set null,
  entry_type text not null check (entry_type in ('credit_sale', 'repayment', 'return_credit', 'adjustment')),
  amount numeric(14, 2) not null check (amount <> 0),
  balance_after numeric(14, 2) not null,
  method text,
  reference text,
  note text,
  client_entry_id uuid,
  created_at timestamptz not null default now()
);
create unique index if not exists idx_credit_ledger_client_entry
  on public.customer_credit_ledger (store_id, client_entry_id) where client_entry_id is not null;
create unique index if not exists idx_credit_ledger_sale_once
  on public.customer_credit_ledger (transaction_id) where entry_type = 'credit_sale';
create unique index if not exists idx_credit_ledger_return_once
  on public.customer_credit_ledger (transaction_id) where entry_type = 'return_credit';
create index if not exists idx_credit_ledger_customer
  on public.customer_credit_ledger (store_id, customer_id, created_at desc);
alter table public.customer_credit_ledger enable row level security;
revoke all on table public.customer_credit_ledger from public, anon, authenticated;

alter table public.payments drop constraint if exists payments_method_check;
alter table public.payments add constraint payments_method_check
  check (method in ('cash', 'mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer', 'credit', 'split'));
alter table public.transaction_returns drop constraint if exists transaction_returns_refund_method_check;
alter table public.transaction_returns add constraint transaction_returns_refund_method_check
  check (refund_method in ('cash', 'mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer', 'credit'));

-- ------------------------------------------------------------ payables
alter table public.suppliers
  add column if not exists payable_balance numeric(14, 2) not null default 0;

create table if not exists public.supplier_payable_ledger (
  id uuid primary key default extensions.gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  supplier_id uuid not null references public.suppliers(id) on delete restrict,
  entry_type text not null check (entry_type in ('receiving_credit', 'payment', 'adjustment')),
  amount numeric(14, 2) not null check (amount <> 0),
  balance_after numeric(14, 2) not null,
  method text,
  reference text,
  note text,
  due_date date,
  client_entry_id uuid,
  created_at timestamptz not null default now()
);
create unique index if not exists idx_payable_ledger_client_entry
  on public.supplier_payable_ledger (store_id, client_entry_id) where client_entry_id is not null;
create index if not exists idx_payable_ledger_supplier
  on public.supplier_payable_ledger (store_id, supplier_id, created_at desc);
alter table public.supplier_payable_ledger enable row level security;
revoke all on table public.supplier_payable_ledger from public, anon, authenticated;

-- ------------------------------------------------- customer/supplier lists
drop function if exists public.list_store_customers(uuid, text, boolean);
create function public.list_store_customers(
  target_store_id uuid,
  search_query text default null,
  include_inactive boolean default false
)
returns table (
  id uuid, store_id uuid, name text, phone text, email text, address text,
  note text, is_active boolean, credit_enabled boolean, credit_limit numeric,
  credit_balance numeric, transaction_count bigint, total_spent numeric,
  last_purchase_at timestamptz, created_at timestamptz, updated_at timestamptz
)
language plpgsql security definer set search_path = public
as $$
declare
  normalized_search text := nullif(lower(btrim(coalesce(search_query, ''))), '');
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Customer access denied';
  end if;
  return query
  select customer_row.id, customer_row.store_id, customer_row.name,
    customer_row.phone, customer_row.email, customer_row.address,
    customer_row.note, customer_row.is_active, customer_row.credit_enabled,
    customer_row.credit_limit, customer_row.credit_balance,
    count(transaction_row.id) filter (
      where transaction_row.status = 'completed'
        and coalesce(transaction_row.metadata ->> 'source', '') <> 'return')::bigint,
    coalesce(sum(transaction_row.total) filter (where transaction_row.status = 'completed'), 0)::numeric,
    max(transaction_row.created_at) filter (
      where transaction_row.status = 'completed'
        and coalesce(transaction_row.metadata ->> 'source', '') <> 'return'),
    customer_row.created_at, customer_row.updated_at
  from public.customers customer_row
  left join public.transactions transaction_row
    on transaction_row.customer_id = customer_row.id
    and transaction_row.store_id = target_store_id
  where customer_row.store_id = target_store_id
    and (coalesce(include_inactive, false) or customer_row.is_active)
    and (normalized_search is null
      or lower(customer_row.name) like '%' || normalized_search || '%'
      or lower(coalesce(customer_row.phone, '')) like '%' || normalized_search || '%')
  group by customer_row.id
  order by lower(customer_row.name), customer_row.created_at desc
  limit 500;
end;
$$;

drop function if exists public.list_terminal_customers(uuid, text, text);
create function public.list_terminal_customers(
  target_store_id uuid,
  terminal_token text,
  search_query text default null
)
returns table (
  id uuid, name text, phone text,
  credit_enabled boolean, credit_limit numeric, credit_balance numeric
)
language plpgsql security definer set search_path = public
as $$
declare
  terminal_identity record;
  normalized_search text := nullif(lower(btrim(coalesce(search_query, ''))), '');
begin
  select * into terminal_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);
  if terminal_identity.device_id is null then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;
  if not app.store_has_module(target_store_id, 'customers') then
    raise exception 'Customer directory is not enabled for this shop';
  end if;
  if normalized_search is null or char_length(normalized_search) < 2 then
    raise exception 'Enter at least two characters to look up a customer';
  end if;
  return query
  select customer_row.id, customer_row.name, customer_row.phone,
    customer_row.credit_enabled, customer_row.credit_limit, customer_row.credit_balance
  from public.customers customer_row
  where customer_row.store_id = target_store_id
    and customer_row.is_active = true
    and (lower(customer_row.name) like '%' || normalized_search || '%'
      or lower(coalesce(customer_row.phone, '')) like '%' || normalized_search || '%')
  order by lower(customer_row.name), customer_row.created_at desc
  limit 50;
end;
$$;

drop function if exists public.list_store_suppliers(uuid);
create function public.list_store_suppliers(target_store_id uuid)
returns table (
  id uuid, store_id uuid, name text, contact_name text, phone text,
  address text, note text, is_active boolean, payable_balance numeric,
  created_at timestamptz, updated_at timestamptz
)
language plpgsql security definer set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Supplier access denied';
  end if;
  return query
  select supplier_row.id, supplier_row.store_id, supplier_row.name,
    supplier_row.contact_name, supplier_row.phone, supplier_row.address,
    supplier_row.note, supplier_row.is_active, supplier_row.payable_balance,
    supplier_row.created_at, supplier_row.updated_at
  from public.suppliers supplier_row
  where supplier_row.store_id = target_store_id
  order by supplier_row.is_active desc, lower(supplier_row.name), supplier_row.created_at;
end;
$$;

-- ------------------------------------------------------------ khaata RPCs
create or replace function public.set_customer_credit(
  target_store_id uuid,
  target_customer_id uuid,
  credit_enabled_value boolean,
  credit_limit_value numeric
)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can change khaata credit';
  end if;
  if credit_limit_value is null or credit_limit_value < 0 then
    raise exception 'Credit limit cannot be negative';
  end if;
  update public.customers customer_row
  set credit_enabled = coalesce(credit_enabled_value, false),
      credit_limit = credit_limit_value,
      updated_at = now()
  where customer_row.id = target_customer_id
    and customer_row.store_id = target_store_id;
  if not found then
    raise exception 'Customer was not found in this shop';
  end if;
  perform app.log_pos_audit(target_store_id, null, 'khaata_credit_settings',
    'customer', target_customer_id, null, null,
    jsonb_build_object('enabled', credit_enabled_value, 'limit', credit_limit_value));
end;
$$;

create or replace function public.list_khaata_balances(target_store_id uuid)
returns table (
  customer_id uuid, name text, phone text, credit_enabled boolean,
  credit_limit numeric, credit_balance numeric
)
language plpgsql security definer set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can view the khaata book';
  end if;
  return query
  select customer_row.id, customer_row.name, customer_row.phone,
    customer_row.credit_enabled, customer_row.credit_limit, customer_row.credit_balance
  from public.customers customer_row
  where customer_row.store_id = target_store_id
    and customer_row.is_active = true
  order by customer_row.credit_balance desc, lower(customer_row.name);
end;
$$;

create or replace function public.list_customer_credit_statement(
  target_store_id uuid,
  target_customer_id uuid,
  row_limit integer default 200
)
returns table (
  id uuid, entry_type text, amount numeric, balance_after numeric,
  method text, reference text, note text, transaction_number text,
  created_at timestamptz
)
language plpgsql security definer set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can view khaata statements';
  end if;
  return query
  select ledger_row.id, ledger_row.entry_type, ledger_row.amount,
    ledger_row.balance_after, ledger_row.method, ledger_row.reference,
    ledger_row.note, transaction_row.transaction_number, ledger_row.created_at
  from public.customer_credit_ledger ledger_row
  left join public.transactions transaction_row
    on transaction_row.id = ledger_row.transaction_id
  where ledger_row.store_id = target_store_id
    and ledger_row.customer_id = target_customer_id
  order by ledger_row.created_at desc, ledger_row.id desc
  limit greatest(1, least(coalesce(row_limit, 200), 1000));
end;
$$;

create or replace function app.post_customer_repayment(
  target_store_id uuid,
  target_customer_id uuid,
  repayment_amount numeric,
  repayment_method text,
  repayment_reference text,
  repayment_note text,
  client_entry_id uuid,
  repayment_member_id uuid,
  repayment_branch_id uuid,
  repayment_shift_id uuid
)
returns numeric
language plpgsql security definer set search_path = public
as $$
declare
  customer_row public.customers%rowtype;
  existing_balance numeric;
begin
  if repayment_amount is null or repayment_amount <= 0 then
    raise exception 'Repayment amount must be greater than zero';
  end if;
  if coalesce(repayment_method, '') not in
    ('cash', 'mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer') then
    raise exception 'Repayment method is not supported';
  end if;
  if client_entry_id is not null then
    select ledger_row.balance_after into existing_balance
    from public.customer_credit_ledger ledger_row
    where ledger_row.store_id = target_store_id
      and ledger_row.client_entry_id = client_entry_id;
    if existing_balance is not null then
      return existing_balance;
    end if;
  end if;
  select * into customer_row
  from public.customers row_lock
  where row_lock.id = target_customer_id
    and row_lock.store_id = target_store_id
  for update;
  if customer_row.id is null then
    raise exception 'Customer was not found in this shop';
  end if;
  if repayment_amount > customer_row.credit_balance + 0.005 then
    raise exception 'Repayment is more than the khaata balance owed';
  end if;
  insert into public.customer_credit_ledger (
    store_id, branch_id, customer_id, member_id, cash_shift_id,
    entry_type, amount, balance_after, method, reference, note, client_entry_id
  ) values (
    target_store_id, repayment_branch_id, target_customer_id,
    repayment_member_id, repayment_shift_id,
    'repayment', -repayment_amount,
    customer_row.credit_balance - repayment_amount,
    repayment_method, repayment_reference, repayment_note, client_entry_id
  );
  update public.customers row_update
  set credit_balance = customer_row.credit_balance - repayment_amount,
      updated_at = now()
  where row_update.id = target_customer_id;
  perform app.log_pos_audit(target_store_id, repayment_branch_id,
    'khaata_repayment', 'customer', target_customer_id, customer_row.name,
    null, jsonb_build_object('amount', repayment_amount, 'method', repayment_method,
      'balanceAfter', customer_row.credit_balance - repayment_amount));
  return customer_row.credit_balance - repayment_amount;
end;
$$;
revoke all on function app.post_customer_repayment(uuid, uuid, numeric, text, text, text, uuid, uuid, uuid, uuid)
  from public, anon, authenticated;

create or replace function public.record_customer_repayment(
  target_store_id uuid,
  target_customer_id uuid,
  repayment_amount numeric,
  repayment_method text,
  repayment_reference text default null,
  repayment_note text default null,
  client_entry_id uuid default null
)
returns numeric
language plpgsql security definer set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can record khaata repayments here';
  end if;
  return app.post_customer_repayment(target_store_id, target_customer_id,
    repayment_amount, repayment_method, repayment_reference, repayment_note,
    client_entry_id, null, null, null);
end;
$$;

create or replace function public.record_terminal_customer_repayment(
  target_store_id uuid,
  terminal_token text,
  target_customer_id uuid,
  repayment_amount numeric,
  repayment_method text,
  repayment_reference text default null,
  client_entry_id uuid default null
)
returns numeric
language plpgsql security definer set search_path = public
as $$
declare
  terminal_identity record;
  open_shift_id uuid;
begin
  select * into terminal_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);
  if terminal_identity.device_id is null then
    raise exception 'Cashier terminal session is invalid or expired';
  end if;
  select shift_row.id into open_shift_id
  from public.cash_shifts shift_row
  where shift_row.store_id = target_store_id
    and shift_row.branch_id = terminal_identity.branch_id
    and shift_row.device_id = terminal_identity.device_id
    and shift_row.member_id = terminal_identity.member_id
    and shift_row.status = 'open'
  order by shift_row.opened_at desc
  limit 1;
  if repayment_method = 'cash' and open_shift_id is null then
    raise exception 'Open a cash shift before taking a cash khaata repayment';
  end if;
  return app.post_customer_repayment(target_store_id, target_customer_id,
    repayment_amount, repayment_method, repayment_reference, null,
    client_entry_id, terminal_identity.member_id, terminal_identity.branch_id,
    open_shift_id);
end;
$$;

-- Return refunded onto the khaata reduces the balance (once per return).
create or replace function app.apply_return_credit_to_khaata()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  original_customer_id uuid;
  refund_amount numeric;
  customer_row public.customers%rowtype;
begin
  if new.refund_method <> 'credit' then
    return new;
  end if;
  select transaction_row.customer_id into original_customer_id
  from public.transactions transaction_row
  where transaction_row.id = new.original_transaction_id
    and transaction_row.store_id = new.store_id;
  if original_customer_id is null then
    raise exception 'Credit refund needs the original sale customer';
  end if;
  select abs(transaction_row.total) into refund_amount
  from public.transactions transaction_row
  where transaction_row.id = new.return_transaction_id
    and transaction_row.store_id = new.store_id;
  select * into customer_row
  from public.customers row_lock
  where row_lock.id = original_customer_id
    and row_lock.store_id = new.store_id
  for update;
  if customer_row.id is null or coalesce(refund_amount, 0) <= 0 then
    return new;
  end if;
  insert into public.customer_credit_ledger (
    store_id, customer_id, transaction_id, member_id,
    entry_type, amount, balance_after, method, reference
  ) values (
    new.store_id, original_customer_id, new.return_transaction_id, new.member_id,
    'return_credit', -refund_amount,
    customer_row.credit_balance - refund_amount, 'credit', new.reason
  )
  on conflict (transaction_id) where entry_type = 'return_credit' do nothing;
  if found then
    update public.customers row_update
    set credit_balance = customer_row.credit_balance - refund_amount,
        updated_at = now()
    where row_update.id = original_customer_id;
  end if;
  return new;
end;
$$;
drop trigger if exists apply_return_credit_to_khaata on public.transaction_returns;
create trigger apply_return_credit_to_khaata
after insert on public.transaction_returns
for each row execute function app.apply_return_credit_to_khaata();

-- ------------------------------------------------------------ payable RPCs
create or replace function public.record_supplier_payable(
  target_store_id uuid,
  target_supplier_id uuid,
  payable_amount numeric,
  paid_now_amount numeric default 0,
  paid_now_method text default 'cash',
  payable_due_date date default null,
  payable_reference text default null,
  payable_note text default null,
  client_entry_id uuid default null
)
returns numeric
language plpgsql security definer set search_path = public
as $$
declare
  supplier_row public.suppliers%rowtype;
  existing_balance numeric;
  new_balance numeric;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can record supplier payables';
  end if;
  if payable_amount is null or payable_amount <= 0 then
    raise exception 'Payable amount must be greater than zero';
  end if;
  if coalesce(paid_now_amount, 0) < 0 or coalesce(paid_now_amount, 0) > payable_amount + 0.005 then
    raise exception 'Paid-now amount cannot exceed the invoice total';
  end if;
  if client_entry_id is not null then
    select ledger_row.balance_after into existing_balance
    from public.supplier_payable_ledger ledger_row
    where ledger_row.store_id = target_store_id
      and ledger_row.client_entry_id = client_entry_id;
    if existing_balance is not null then
      select row_lock.payable_balance into existing_balance
      from public.suppliers row_lock where row_lock.id = target_supplier_id;
      return existing_balance;
    end if;
  end if;
  select * into supplier_row
  from public.suppliers row_lock
  where row_lock.id = target_supplier_id
    and row_lock.store_id = target_store_id
  for update;
  if supplier_row.id is null then
    raise exception 'Supplier was not found in this shop';
  end if;
  new_balance := supplier_row.payable_balance + payable_amount;
  insert into public.supplier_payable_ledger (
    store_id, supplier_id, entry_type, amount, balance_after,
    reference, note, due_date, client_entry_id
  ) values (
    target_store_id, target_supplier_id, 'receiving_credit', payable_amount,
    new_balance, payable_reference, payable_note, payable_due_date, client_entry_id
  );
  if coalesce(paid_now_amount, 0) > 0 then
    new_balance := new_balance - paid_now_amount;
    insert into public.supplier_payable_ledger (
      store_id, supplier_id, entry_type, amount, balance_after,
      method, reference, note
    ) values (
      target_store_id, target_supplier_id, 'payment', -paid_now_amount,
      new_balance, coalesce(paid_now_method, 'cash'), payable_reference,
      'Paid at receiving'
    );
  end if;
  update public.suppliers row_update
  set payable_balance = new_balance, updated_at = now()
  where row_update.id = target_supplier_id;
  perform app.log_pos_audit(target_store_id, null, 'supplier_payable_recorded',
    'supplier', target_supplier_id, supplier_row.name, null,
    jsonb_build_object('amount', payable_amount, 'paidNow', coalesce(paid_now_amount, 0),
      'dueDate', payable_due_date, 'balanceAfter', new_balance));
  return new_balance;
end;
$$;

create or replace function public.record_supplier_payment(
  target_store_id uuid,
  target_supplier_id uuid,
  payment_amount numeric,
  payment_method text,
  payment_reference text default null,
  payment_note text default null,
  client_entry_id uuid default null
)
returns numeric
language plpgsql security definer set search_path = public
as $$
declare
  supplier_row public.suppliers%rowtype;
  existing_balance numeric;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can record supplier payments';
  end if;
  if payment_amount is null or payment_amount <= 0 then
    raise exception 'Payment amount must be greater than zero';
  end if;
  if coalesce(payment_method, '') not in
    ('cash', 'mmqr', 'kbzpay', 'wavepay', 'aya_pay', 'cb_pay', 'bank_transfer') then
    raise exception 'Payment method is not supported';
  end if;
  if client_entry_id is not null then
    select ledger_row.balance_after into existing_balance
    from public.supplier_payable_ledger ledger_row
    where ledger_row.store_id = target_store_id
      and ledger_row.client_entry_id = client_entry_id;
    if existing_balance is not null then
      return existing_balance;
    end if;
  end if;
  select * into supplier_row
  from public.suppliers row_lock
  where row_lock.id = target_supplier_id
    and row_lock.store_id = target_store_id
  for update;
  if supplier_row.id is null then
    raise exception 'Supplier was not found in this shop';
  end if;
  if payment_amount > supplier_row.payable_balance + 0.005 then
    raise exception 'Payment is more than the amount owed to this supplier';
  end if;
  insert into public.supplier_payable_ledger (
    store_id, supplier_id, entry_type, amount, balance_after,
    method, reference, note, client_entry_id
  ) values (
    target_store_id, target_supplier_id, 'payment', -payment_amount,
    supplier_row.payable_balance - payment_amount,
    payment_method, payment_reference, payment_note, client_entry_id
  );
  update public.suppliers row_update
  set payable_balance = supplier_row.payable_balance - payment_amount,
      updated_at = now()
  where row_update.id = target_supplier_id;
  perform app.log_pos_audit(target_store_id, null, 'supplier_payment_recorded',
    'supplier', target_supplier_id, supplier_row.name, null,
    jsonb_build_object('amount', payment_amount, 'method', payment_method,
      'balanceAfter', supplier_row.payable_balance - payment_amount));
  return supplier_row.payable_balance - payment_amount;
end;
$$;

create or replace function public.list_supplier_payable_balances(target_store_id uuid)
returns table (
  supplier_id uuid, name text, payable_balance numeric, oldest_due_date date
)
language plpgsql security definer set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can view supplier payables';
  end if;
  return query
  select supplier_row.id, supplier_row.name, supplier_row.payable_balance,
    (select min(ledger_row.due_date)
     from public.supplier_payable_ledger ledger_row
     where ledger_row.supplier_id = supplier_row.id
       and ledger_row.entry_type = 'receiving_credit'
       and ledger_row.due_date is not null)
  from public.suppliers supplier_row
  where supplier_row.store_id = target_store_id
    and supplier_row.is_active = true
  order by supplier_row.payable_balance desc, lower(supplier_row.name);
end;
$$;

create or replace function public.list_supplier_payable_statement(
  target_store_id uuid,
  target_supplier_id uuid,
  row_limit integer default 500
)
returns table (
  id uuid, entry_type text, amount numeric, balance_after numeric,
  method text, reference text, note text, due_date date, created_at timestamptz
)
language plpgsql security definer set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can view supplier statements';
  end if;
  return query
  select ledger_row.id, ledger_row.entry_type, ledger_row.amount,
    ledger_row.balance_after, ledger_row.method, ledger_row.reference,
    ledger_row.note, ledger_row.due_date, ledger_row.created_at
  from public.supplier_payable_ledger ledger_row
  where ledger_row.store_id = target_store_id
    and ledger_row.supplier_id = target_supplier_id
  order by ledger_row.created_at asc, ledger_row.id asc
  limit greatest(1, least(coalesce(row_limit, 500), 2000));
end;
$$;

revoke all on function public.list_store_customers(uuid, text, boolean) from public, anon;
revoke all on function public.list_terminal_customers(uuid, text, text) from public;
revoke all on function public.list_store_suppliers(uuid) from public, anon;
revoke all on function public.set_customer_credit(uuid, uuid, boolean, numeric) from public, anon;
revoke all on function public.list_khaata_balances(uuid) from public, anon;
revoke all on function public.list_customer_credit_statement(uuid, uuid, integer) from public, anon;
revoke all on function public.record_customer_repayment(uuid, uuid, numeric, text, text, text, uuid) from public, anon;
revoke all on function public.record_terminal_customer_repayment(uuid, text, uuid, numeric, text, text, uuid) from public;
revoke all on function public.record_supplier_payable(uuid, uuid, numeric, numeric, text, date, text, text, uuid) from public, anon;
revoke all on function public.record_supplier_payment(uuid, uuid, numeric, text, text, text, uuid) from public, anon;
revoke all on function public.list_supplier_payable_balances(uuid) from public, anon;
revoke all on function public.list_supplier_payable_statement(uuid, uuid, integer) from public, anon;
grant execute on function public.list_store_customers(uuid, text, boolean) to authenticated;
grant execute on function public.list_terminal_customers(uuid, text, text) to anon, authenticated;
grant execute on function public.list_store_suppliers(uuid) to authenticated;
grant execute on function public.set_customer_credit(uuid, uuid, boolean, numeric) to authenticated;
grant execute on function public.list_khaata_balances(uuid) to authenticated;
grant execute on function public.list_customer_credit_statement(uuid, uuid, integer) to authenticated;
grant execute on function public.record_customer_repayment(uuid, uuid, numeric, text, text, text, uuid) to authenticated;
grant execute on function public.record_terminal_customer_repayment(uuid, text, uuid, numeric, text, text, uuid) to anon, authenticated;
grant execute on function public.record_supplier_payable(uuid, uuid, numeric, numeric, text, date, text, text, uuid) to authenticated;
grant execute on function public.record_supplier_payment(uuid, uuid, numeric, text, text, text, uuid) to authenticated;
grant execute on function public.list_supplier_payable_balances(uuid) to authenticated;
grant execute on function public.list_supplier_payable_statement(uuid, uuid, integer) to authenticated;

-- Expected cash also counts cash khaata repayments taken on the shift
-- (U1 body + marked term).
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
      select sum(ledger_row.amount * -1)
      from public.customer_credit_ledger ledger_row
      where ledger_row.cash_shift_id = shift_row.id
        and ledger_row.entry_type = 'repayment'
        and ledger_row.method = 'cash'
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

-- Sale wrapper: U3 body + marked U4a khaata blocks.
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
  verified_branch_id uuid;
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
  -- U3 expiry guard / FEFO
  sale_business_date date;
  expired_policy text;
  expiry_override_ids uuid[];
  expiry_overridden boolean := false;
  guard_row record;
  lot_row record;
  remaining_to_deplete numeric;
  -- U4a khaata credit tender
  credit_amount numeric := 0;
  credit_customer_id uuid;
  credit_customer_row public.customers%rowtype;
begin
  target_store_id := nullif(transaction_payload ->> 'storeId', '')::uuid;
  payload_local_id := nullif(btrim(coalesce(transaction_payload ->> 'localId', '')), '');

  if target_store_id is null then
    raise exception 'Transaction payload is missing storeId';
  end if;

  if terminal_token is null or btrim(terminal_token) = '' then
    raise exception 'Sales must be completed from a registered cashier terminal with an open cash shift';
  end if;

  select identity_row.device_id, identity_row.member_id, identity_row.member_name, identity_row.member_role, identity_row.branch_id
  into verified_device_id, verified_member_id, verified_member_name, verified_member_role, verified_branch_id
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

  -- U4a khaata: a credit tender posts to the customer's ledger in this
  -- same transaction. Lock the customer row so two terminals cannot both
  -- spend the last of the limit; an offline sale that exceeds the limit
  -- by sync time is rejected with a clear error (dead-letter), never
  -- silently converted to cash.
  select coalesce(sum(coalesce(nullif(payment_entry ->> 'amount', '')::numeric, 0)), 0)
  into credit_amount
  from jsonb_array_elements(coalesce(transaction_payload -> 'payments', '[]'::jsonb)) as payment_entry
  where payment_entry ->> 'method' = 'credit';
  if credit_amount > 0 then
    if coalesce(transaction_payload ->> 'customerId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Credit sale needs a customer on the khaata';
    end if;
    credit_customer_id := (transaction_payload ->> 'customerId')::uuid;
    select * into credit_customer_row
    from public.customers customer_row
    where customer_row.id = credit_customer_id
      and customer_row.store_id = target_store_id
    for update;
    if credit_customer_row.id is null or not credit_customer_row.is_active then
      raise exception 'Credit customer was not found in this shop';
    end if;
    if not credit_customer_row.credit_enabled then
      raise exception 'Credit is not enabled for this customer';
    end if;
    if credit_customer_row.credit_balance + credit_amount > credit_customer_row.credit_limit + 0.005 then
      raise exception 'Credit limit exceeded for this customer';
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


  -- U3 expiry guard: expired-lot units are not sellable. Untracked stock
  -- (received before lot tracking) and fresh lots always sell; only a
  -- product whose remaining units are all expired blocks, unless the shop
  -- policy is manager_override, the seller is a manager, and the payload
  -- names the product as explicitly overridden.
  sale_business_date := (coalesce(nullif(transaction_payload ->> 'createdAt', '')::timestamptz, now())
    at time zone 'Asia/Yangon')::date;
  select store_row.expired_sale_policy into expired_policy
  from public.stores store_row where store_row.id = target_store_id;
  select coalesce(array_agg(value::uuid), array[]::uuid[]) into expiry_override_ids
  from jsonb_array_elements_text(coalesce(transaction_payload -> 'expiryOverrideProductIds', '[]'::jsonb)) as value
  where value ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  for guard_row in
    select item.product_id,
      sum(item.quantity) as requested,
      coalesce((select inventory.quantity from public.branch_inventory inventory
        where inventory.branch_id = verified_branch_id
          and inventory.product_id = item.product_id), 0) as branch_stock,
      coalesce((select sum(lot.quantity) from public.stock_items lot
        where lot.store_id = target_store_id and lot.product_id = item.product_id
          and lot.branch_id = verified_branch_id
          and lot.quantity > 0 and lot.expiry_date is not null
          and lot.expiry_date < sale_business_date), 0) as expired_qty,
      coalesce((select sum(lot.quantity) from public.stock_items lot
        where lot.store_id = target_store_id and lot.product_id = item.product_id
          and lot.branch_id = verified_branch_id
          and lot.quantity > 0
          and (lot.expiry_date is null or lot.expiry_date >= sale_business_date)), 0) as fresh_lot_qty,
      coalesce((select sum(lot.quantity) from public.stock_items lot
        where lot.store_id = target_store_id and lot.product_id = item.product_id
          and lot.branch_id = verified_branch_id
          and lot.quantity > 0), 0) as lot_qty,
      (select product_row.name from public.products product_row
        where product_row.id = item.product_id) as product_name
    from (
      select (entry ->> 'productId')::uuid as product_id,
        sum(coalesce(nullif(entry ->> 'quantity', '')::numeric, 0)) as quantity
      from jsonb_array_elements(coalesce(transaction_payload -> 'items', '[]'::jsonb)) as entry
      where (entry ->> 'productId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      group by 1
    ) item
    group by item.product_id
  loop
    if guard_row.expired_qty > 0
      and guard_row.requested > greatest(guard_row.branch_stock - guard_row.lot_qty, 0) + guard_row.fresh_lot_qty then
      if expired_policy = 'manager_override'
        and verified_member_role = 'manager'
        and guard_row.product_id = any (expiry_override_ids) then
        expiry_overridden := true;
      else
        raise exception 'Expired stock cannot be sold: %', coalesce(guard_row.product_name, 'product');
      end if;
    end if;
  end loop;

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
      'expiryOverridden', expiry_overridden,
      'syncedAt', now()
    )
  where transaction_row.id = inserted_transaction_id;

  if credit_amount > 0 then
    insert into public.customer_credit_ledger (
      store_id, branch_id, customer_id, transaction_id, member_id,
      entry_type, amount, balance_after, method, reference
    ) values (
      target_store_id, verified_branch_id, credit_customer_id,
      inserted_transaction_id, verified_member_id,
      'credit_sale', credit_amount,
      credit_customer_row.credit_balance + credit_amount, 'credit',
      transaction_payload ->> 'transactionNumber'
    )
    on conflict (transaction_id) where entry_type = 'credit_sale' do nothing;
    if found then
      update public.customers customer_row
      set credit_balance = credit_customer_row.credit_balance + credit_amount,
          updated_at = now()
      where customer_row.id = credit_customer_id;
      perform app.log_pos_audit(
        target_store_id, verified_branch_id, 'khaata_credit_sale', 'customer',
        credit_customer_id, credit_customer_row.name, null,
        jsonb_build_object('amount', credit_amount, 'transactionId', inserted_transaction_id,
          'balanceAfter', credit_customer_row.credit_balance + credit_amount)
      );
    end if;
  end if;

  if discount_approval_id is not null then
    update public.discount_approvals approval_row
    set used_at = now(),
        used_transaction_id = inserted_transaction_id,
        used_local_id = payload_local_id
    where approval_row.id = discount_approval_id;
  end if;


  -- U3 FEFO depletion: consume lots earliest-expiry first (undated last)
  -- and stamp the batch actually sold onto the transaction line.
  for guard_row in
    select item.product_id, item.quantity as requested
    from (
      select (entry ->> 'productId')::uuid as product_id,
        sum(coalesce(nullif(entry ->> 'quantity', '')::numeric, 0)) as quantity
      from jsonb_array_elements(coalesce(transaction_payload -> 'items', '[]'::jsonb)) as entry
      where (entry ->> 'productId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      group by 1
    ) item
  loop
    remaining_to_deplete := guard_row.requested;
    for lot_row in
      select lot.id, lot.quantity, lot.batch_number
      from public.stock_items lot
      where lot.store_id = target_store_id
        and lot.product_id = guard_row.product_id
        and lot.branch_id = verified_branch_id
        and lot.quantity > 0
      order by lot.expiry_date asc nulls last, lot.created_at asc, lot.id asc
      for update
    loop
      exit when remaining_to_deplete <= 0;
      update public.stock_items lot
      set quantity = greatest(lot.quantity - remaining_to_deplete, 0),
          status = case when lot.quantity - remaining_to_deplete <= 0 then 'sold' else lot.status end,
          updated_at = now()
      where lot.id = lot_row.id;
      if lot_row.batch_number is not null then
        update public.transaction_items item_row
        set batch_number = coalesce(item_row.batch_number, lot_row.batch_number)
        where item_row.transaction_id = inserted_transaction_id
          and item_row.product_id = guard_row.product_id
          and item_row.batch_number is null;
      end if;
      remaining_to_deplete := remaining_to_deplete - lot_row.quantity;
    end loop;
  end loop;
  if expiry_overridden then
    perform app.log_pos_audit(
      target_store_id,
      verified_branch_id,
      'expired_sale_override', 'transaction', inserted_transaction_id, verified_member_name, null,
      jsonb_build_object('managerMemberId', verified_member_id, 'productIds', to_jsonb(expiry_override_ids))
    );
  end if;

  perform app.allocate_transaction_discount(inserted_transaction_id);
  return inserted_transaction_id;
end;
$$;
revoke all on function public.record_offline_transaction_branch_unscoped(jsonb, text) from public, anon, authenticated;
