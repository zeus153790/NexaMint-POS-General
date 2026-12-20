-- Pre-flight for 20261220120000_sale_time_clamp_received_at.sql
--
-- Run in the Supabase SQL editor BEFORE applying the migration, on staging
-- first and again on production. Read-only. This migration redefines no
-- RPC body (it adds columns, two BEFORE INSERT triggers, and
-- get_server_time), so there is no wrapper-chain drift to reconcile; the
-- checks below confirm the objects it depends on and show the current
-- exposure (how many existing rows carry implausible device times).

-- 1. Required objects exist. Expect one row, all true.
select
  to_regclass('public.transactions') is not null as transactions_exists,
  to_regclass('public.payments') is not null as payments_exists,
  to_regprocedure('public.record_offline_transaction(jsonb,text)') is not null as sale_rpc_exists;

-- 2. Whether this migration (or part of it) is already applied.
--    All false before first apply; all true after. Mixed = investigate.
select
  exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'transactions'
      and column_name = 'received_at'
  ) as received_at_column,
  exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'transactions'
      and column_name = 'client_created_at'
  ) as client_created_at_column,
  exists (
    select 1 from pg_trigger
    where tgname = 'transactions_clamp_client_time' and not tgisinternal
  ) as transactions_trigger,
  exists (
    select 1 from pg_trigger
    where tgname = 'payments_clamp_client_time' and not tgisinternal
  ) as payments_trigger,
  to_regprocedure('public.get_server_time()') is not null as get_server_time_exists;

-- 3. Exposure in existing data: sales dated in the future or implausibly
--    old relative to server now. Informational only; the migration does
--    not rewrite existing rows. Non-zero future-dated rows are evidence a
--    terminal clock is already wrong.
select
  count(*) filter (where created_at > now() + interval '15 minutes') as future_dated_sales,
  count(*) filter (where created_at < now() - interval '7 days') as older_than_7d_sales,
  count(*) as total_sales,
  min(created_at) as oldest_created_at,
  max(created_at) as newest_created_at
from public.transactions;

-- 4. Confirm no other trigger already rewrites transactions.created_at
--    (would fight the clamp). Expect only the rows you recognise; before
--    this migration there should be no BEFORE INSERT trigger on
--    transactions that assigns created_at.
select tgname, pg_get_triggerdef(oid) as definition
from pg_trigger
where tgrelid = 'public.transactions'::regclass and not tgisinternal;
