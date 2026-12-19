-- Hotfix 2: ambiguous column references (ERROR 42702) in returns,
-- open-order history, and terminal-device revocation.
--
-- Same pre-existing bug class as 20261219000001 (save_open_order): a
-- PL/pgSQL variable / OUT parameter shares a name with a table column and
-- an unqualified reference in a SQL statement raises
-- 'column reference "..." is ambiguous' at runtime. Function creation
-- succeeds; only execution fails. A full audit of every live public RPC
-- (70 frontend-called functions plus internal wrapper/base layers and
-- app.* helpers/triggers, reconstructed through the create-or-replace +
-- alter-rename chains) found exactly three affected functions:
--
-- 1. process_pos_return_customer_attribution_base (body from
--    20261006000000, renamed 20261009000000): declared variable
--    return_transaction_id vs transaction_returns.return_transaction_id in
--    UPDATE ... WHERE return_row.return_transaction_id =
--    return_transaction_id. The statement is unconditional, so EVERY
--    manager POS return (cash included) failed and rolled back atomically
--    -- no refund, no restock, no return record -- even though
--    get_returnable_transaction lookup worked. Exposed by whole-kyat
--    acceptance test case 14. Fix: rename the local variable to
--    created_return_transaction_id. NOTE: '#variable_conflict use_column'
--    must NOT be used here (unlike save_open_order): it would resolve the
--    RHS to the column, making the WHERE true for every
--    transaction_returns row of the store and overwriting refund_method
--    store-wide on each return.
-- 2. list_open_order_events (20261212000000): OUT parameter id vs
--    open_orders.id in WHERE id = target_order_id. Viewing a held order's
--    history always failed after module/auth checks. Fix: alias-qualify.
-- 3. revoke_cashier_terminal_device (20261003000000): OUT parameter id vs
--    cashier_terminal_devices.id in UPDATE ... WHERE id = revoked_device.id.
--    Owners could never revoke a terminal device; the device stayed active
--    and its sessions were never revoked. Fix: alias-qualify.
--
-- Bodies are otherwise verbatim from the current live definitions.
-- Signatures, result shapes and privileges are unchanged, so this is safe
-- to apply while old and new frontends are live. Re-running is a no-op
-- redefinition (drift guards accept both the broken and fixed bodies).

do $$
declare
  function_body text;
begin
  if to_regprocedure('public.process_pos_return_customer_attribution_base(uuid,uuid,jsonb,text,text,text)') is null then
    raise exception 'Ambiguity hotfix 2 aborted: process_pos_return_customer_attribution_base is missing. Apply the earlier migrations first.';
  end if;
  select pg_get_functiondef('public.process_pos_return_customer_attribution_base(uuid,uuid,jsonb,text,text,text)'::regprocedure)
    into function_body;
  if function_body not like '%process_pos_return_branch_unscoped%'
    or (function_body not like '%return_row.return_transaction_id = return_transaction_id%'
        and function_body not like '%created_return_transaction_id%') then
    raise exception 'Ambiguity hotfix 2 aborted: live process_pos_return_customer_attribution_base body does not match the repository definition (drift). Reconcile by hand instead of overwriting.';
  end if;

  if to_regprocedure('public.list_open_order_events(uuid,uuid,text)') is null then
    raise exception 'Ambiguity hotfix 2 aborted: list_open_order_events is missing. Apply the earlier migrations first.';
  end if;
  select pg_get_functiondef('public.list_open_order_events(uuid,uuid,text)'::regprocedure)
    into function_body;
  if function_body not like '%Open order history is unavailable%'
    or (function_body not like '%where id = target_order_id%'
        and function_body not like '%order_record.id = target_order_id%') then
    raise exception 'Ambiguity hotfix 2 aborted: live list_open_order_events body does not match the repository definition (drift). Reconcile by hand instead of overwriting.';
  end if;

  if to_regprocedure('public.revoke_cashier_terminal_device(uuid,uuid)') is null then
    raise exception 'Ambiguity hotfix 2 aborted: revoke_cashier_terminal_device is missing. Apply the earlier migrations first.';
  end if;
  select pg_get_functiondef('public.revoke_cashier_terminal_device(uuid,uuid)'::regprocedure)
    into function_body;
  if function_body not like '%Close the active cash shift before revoking this terminal%'
    or (function_body not like '%where id = revoked_device.id%'
        and function_body not like '%where device_row.id = revoked_device.id%') then
    raise exception 'Ambiguity hotfix 2 aborted: live revoke_cashier_terminal_device body does not match the repository definition (drift). Reconcile by hand instead of overwriting.';
  end if;
end;
$$;

create or replace function public.process_pos_return_customer_attribution_base(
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
-- Hotfix 20261219000002: local variable renamed return_transaction_id ->
-- created_return_transaction_id. The old name is also a column of
-- public.transaction_returns, so the unqualified RHS in
-- "return_row.return_transaction_id = return_transaction_id" raised
-- ERROR 42702 and every POS return rolled back. Body otherwise identical
-- to the live definition (20261006, renamed 20261009). Do NOT replace this
-- with #variable_conflict use_column: that would resolve the RHS to the
-- column and update every transaction_returns row of the store.
declare
  manager_identity record;
  normalized_method text := lower(btrim(coalesce(refund_method, '')));
  delegated_method text;
  return_result jsonb;
  created_return_transaction_id uuid;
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

  created_return_transaction_id := nullif(return_result ->> 'id', '')::uuid;
  if created_return_transaction_id is null then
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
    and return_row.return_transaction_id = created_return_transaction_id;

  update public.payments payment
  set
    method = normalized_method,
    payment_account_id = default_payment_account_id,
    metadata = coalesce(payment.metadata, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
      'refundMethod', normalized_method,
      'paymentAccountId', default_payment_account_id
    ))
  where payment.store_id = target_store_id
    and payment.transaction_id = created_return_transaction_id
    and payment.status = 'completed'
    and coalesce(payment.metadata ->> 'source', '') = 'return';

  update public.transactions transaction_row
  set metadata = coalesce(transaction_row.metadata, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
    'refundMethod', normalized_method,
    'paymentAccountId', default_payment_account_id
  ))
  where transaction_row.id = created_return_transaction_id
    and transaction_row.store_id = target_store_id;

  -- Returned cost belongs to owner profitability records, never a manager's
  -- terminal response. The stored transaction remains available to the owner.
  return (return_result || jsonb_build_object('refundMethod', normalized_method)) - 'restockedCost';
end;
$$;

create or replace function public.list_open_order_events(
  target_store_id uuid,
  target_order_id uuid,
  terminal_token text default null
)
returns table (
  id uuid, event_type text, version integer, actor_name text, event_data jsonb, created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
-- Hotfix 20261219000002: qualified open_orders.id/store_id with the
-- order_record alias. OUT parameter "id" collided with open_orders.id in
-- the unqualified WHERE, raising ERROR 42702 and breaking open-order
-- history. Body otherwise identical to 20261212.
declare
  order_row public.open_orders%rowtype;
  terminal_identity record;
  owner_access boolean := false;
  resolved_branch_id uuid;
begin
  if target_store_id is null or target_order_id is null
    or not app.store_has_module(target_store_id, 'open_orders') then
    raise exception 'Open order history is unavailable';
  end if;
  if auth.uid() is not null and app.can_manage_store_staff(target_store_id) then
    owner_access := true;
  else
    select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null or terminal_identity.member_role <> 'manager' then
      raise exception 'Manager access is required to view order history';
    end if;
    resolved_branch_id := terminal_identity.branch_id;
  end if;
  select * into order_row from public.open_orders order_record
  where order_record.id = target_order_id and order_record.store_id = target_store_id;
  if order_row.id is null then raise exception 'Open order was not found'; end if;
  if not owner_access and order_row.branch_id <> resolved_branch_id then raise exception 'Order belongs to another branch'; end if;
  return query
  select event.id, event.event_type, event.version, coalesce(actor.name, 'Shop owner'), event.event_data, event.created_at
  from public.open_order_events event
  left join public.store_members actor
    on actor.id = event.actor_member_id and actor.store_id = event.store_id
  where event.store_id = target_store_id and event.order_id = target_order_id
    and (owner_access or event.branch_id = resolved_branch_id)
  order by event.created_at desc
  limit 100;
end;
$$;

create or replace function public.revoke_cashier_terminal_device(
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
-- Hotfix 20261219000002: qualified cashier_terminal_devices.id with the
-- device_row alias. OUT parameter "id" collided with the column in the
-- unqualified UPDATE WHERE, raising ERROR 42702 so terminal devices could
-- never be revoked (sessions stayed valid). Body otherwise identical to
-- 20261003.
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

  update public.cashier_terminal_devices device_row
  set is_active = false, revoked_at = now()
  where device_row.id = revoked_device.id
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

-- Privileges re-asserted exactly as the live definitions had them:
-- the returns base layer is internal only; the other two keep their
-- existing grants (create or replace preserves privileges, this is
-- belt-and-braces against drift).
revoke all on function public.process_pos_return_customer_attribution_base(uuid, uuid, jsonb, text, text, text) from public, anon, authenticated;
revoke all on function public.list_open_order_events(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.list_open_order_events(uuid, uuid, text) to anon, authenticated;
revoke all on function public.revoke_cashier_terminal_device(uuid, uuid) from public;
grant execute on function public.revoke_cashier_terminal_device(uuid, uuid) to authenticated;
