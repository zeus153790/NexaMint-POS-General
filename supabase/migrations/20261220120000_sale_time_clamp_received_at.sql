-- Sale time validation: server clamp of client createdAt + received_at.
--
-- Audit finding (Silent Essentials 2026-12-20, section 3): the sale RPC
-- chain inserts the device-supplied createdAt unbounded
-- (record_offline_transaction_base: coalesce((payload->>'createdAt')::
-- timestamptz, now())), and payments.paid_at trusts it too. A tablet whose
-- clock reset after a flat battery lands a day of sales in the wrong
-- business date; a dishonest cashier can backdate into a closed period.
--
-- Why a trigger instead of redefining the sale RPC: the RPC is a rename-
-- wrapper chain (open_order -> customer_attribution -> myanmar_ops ->
-- branch_unscoped -> base). Redefining the base function means copying
-- ~380 lines and risking drift against every layer above it, for a change
-- that is purely "bound this timestamp at insert". A BEFORE INSERT trigger
-- on public.transactions / public.payments enforces the same bound for
-- every present and future writer (sale RPC, returns, any later import),
-- touches no wrapper layer, and cannot disturb idempotency
-- (unique(store_id, local_id) early-return), whole-kyat rounding, tax, or
-- shift logic, none of which read created_at. Rollback is dropping two
-- triggers; no function body needs restoring.
--
-- Bounds (server now() at insert = sync/receipt time):
--   created_at > now() + 15 minutes  -> clamped to now(), flag 'future'
--   created_at < now() - 7 days      -> clamped to now() - 7 days,
--                                       flag 'stale'
-- Inside the window the device time is kept exactly: a genuinely offline
-- sale synced hours or a few days later keeps its real business date.
-- Nothing is rejected: rejecting would poison the offline queue (cash
-- already taken, receipt printed) for a clock problem the cashier may not
-- be able to fix. The original device time is preserved in
-- client_created_at and metadata so an owner can still audit what the
-- terminal claimed, and received_at records when the server first saw the
-- row. metadata.clockClamped is only set when a clamp actually happened.
--
-- Returns insert with created_at = now(), so they pass through untouched
-- apart from gaining received_at/client_created_at.
--
-- Also adds public.get_server_time() so terminals can detect clock skew
-- at unlock and warn the cashier before sales are misdated. It returns
-- only the server clock; no store data, safe for anon (a locked terminal
-- has no owner session yet).
--
-- Frontend tolerance: terminals that predate this migration never call
-- get_server_time and send the same payload as before; new terminals
-- treat a missing RPC (migration not yet applied) as "skew unknown" and
-- stay silent. Safe to apply before or after the frontend deploy.
-- Idempotent: safe to re-run. Preflight/test/rollback:
-- supabase/tests/sale_time_clamp_{preflight,test,rollback}.sql

do $$
begin
  if to_regclass('public.transactions') is null
    or to_regclass('public.payments') is null then
    raise exception 'Sale time clamp migration aborted: transactions/payments tables are missing. Apply the earlier migrations first.';
  end if;
  if to_regprocedure('public.record_offline_transaction(jsonb,text)') is null then
    raise exception 'Sale time clamp migration aborted: record_offline_transaction is missing. Apply the earlier migrations first.';
  end if;
end;
$$;

-- When the server first received the row, and what the device claimed.
-- Nullable with no default: rows recorded before this migration keep NULL
-- rather than a fabricated receipt time.
alter table public.transactions
  add column if not exists received_at timestamptz,
  add column if not exists client_created_at timestamptz;

comment on column public.transactions.received_at is
  'Server time when the row was first inserted (sync receipt time). NULL for rows predating 20261220000001.';
comment on column public.transactions.client_created_at is
  'Device-supplied createdAt before server clamping. Equals created_at unless metadata.clockClamped is set.';

create index if not exists transactions_store_received_at_idx
  on public.transactions (store_id, received_at)
  where received_at is not null;

create or replace function public.clamp_transaction_client_time()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  server_now timestamptz := now();
  clamp_flag text;
begin
  new.received_at := coalesce(new.received_at, server_now);
  new.client_created_at := coalesce(new.client_created_at, new.created_at);

  if new.created_at > server_now + interval '15 minutes' then
    new.created_at := server_now;
    clamp_flag := 'future';
  elsif new.created_at < server_now - interval '7 days' then
    new.created_at := server_now - interval '7 days';
    clamp_flag := 'stale';
  end if;

  if clamp_flag is not null then
    new.metadata := coalesce(new.metadata, '{}'::jsonb) || jsonb_build_object(
      'clockClamped', clamp_flag,
      'clientCreatedAt', new.client_created_at,
      'receivedAt', new.received_at
    );
  end if;

  return new;
end;
$$;

drop trigger if exists transactions_clamp_client_time on public.transactions;
create trigger transactions_clamp_client_time
  before insert on public.transactions
  for each row
  execute function public.clamp_transaction_client_time();

-- payments.paid_at is written from the same device createdAt in the sale
-- RPC; bound it identically so payment reports cannot disagree with the
-- transaction date. No flag column here: the parent transaction row
-- carries clockClamped/client_created_at for the same sale.
create or replace function public.clamp_payment_client_time()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  server_now timestamptz := now();
begin
  if new.paid_at > server_now + interval '15 minutes' then
    new.paid_at := server_now;
  elsif new.paid_at < server_now - interval '7 days' then
    new.paid_at := server_now - interval '7 days';
  end if;
  return new;
end;
$$;

drop trigger if exists payments_clamp_client_time on public.payments;
create trigger payments_clamp_client_time
  before insert on public.payments
  for each row
  execute function public.clamp_payment_client_time();

revoke all on function public.clamp_transaction_client_time() from public, anon, authenticated;
revoke all on function public.clamp_payment_client_time() from public, anon, authenticated;

-- Clock-skew probe for terminals at unlock. Returns only now().
create or replace function public.get_server_time()
returns timestamptz
language sql
volatile
set search_path = public
as $$
  select now();
$$;

revoke all on function public.get_server_time() from public;
grant execute on function public.get_server_time() to anon, authenticated;
