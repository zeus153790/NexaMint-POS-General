-- Sale time clamp acceptance test for
-- 20261220120000_sale_time_clamp_received_at.sql
--
-- Run in the Supabase SQL editor on STAGING after applying the migration.
-- Everything runs inside one transaction rolled back at the end; it
-- borrows the first store and inserts fixture transactions/payments
-- directly (the trigger is the unit under test, not the sale RPC, whose
-- idempotency/rounding/shift behaviour this migration does not touch).
-- Every case prints PASS; any failure raises and aborts.
--
-- Cases: normal time untouched, future >15min clamped to now + flagged,
-- future within 15min kept, stale >7d clamped to now-7d + flagged,
-- offline 3d kept, received_at/client_created_at recorded, payment
-- paid_at bounded both ways, get_server_time sane.

begin;

do $$
declare
  test_store_id uuid;
  row_created timestamptz;
  row_received timestamptz;
  row_client timestamptz;
  row_flag text;
  paid timestamptz;
  server_time timestamptz;
begin
  select id into test_store_id from public.stores order by created_at limit 1;
  if test_store_id is null then
    raise exception 'sale_time_clamp_test: no store exists to borrow';
  end if;

  -- 1. Normal sale time: untouched, received_at set, no flag.
  insert into public.transactions (store_id, local_id, transaction_number, status, total, created_at)
  values (test_store_id, 's3-clamp-normal', 'S3-CLAMP-NORMAL', 'completed', 1000, now() - interval '2 hours')
  returning created_at, received_at, client_created_at, metadata ->> 'clockClamped'
  into row_created, row_received, row_client, row_flag;
  if row_created > now() - interval '1 hour 59 minutes'
     or row_received is null or row_flag is not null
     or row_client <> row_created then
    raise exception 'FAIL 1 normal: created=% received=% client=% flag=%', row_created, row_received, row_client, row_flag;
  end if;
  raise notice 'PASS 1 normal time untouched, received_at recorded';

  -- 2. Future clock (tablet set a day ahead): clamped to now, flagged,
  --    original preserved.
  insert into public.transactions (store_id, local_id, transaction_number, status, total, created_at)
  values (test_store_id, 's3-clamp-future', 'S3-CLAMP-FUTURE', 'completed', 1000, now() + interval '1 day')
  returning created_at, received_at, client_created_at, metadata ->> 'clockClamped'
  into row_created, row_received, row_client, row_flag;
  if row_created > now() + interval '1 minute'
     or row_flag <> 'future'
     or row_client < now() + interval '23 hours' then
    raise exception 'FAIL 2 future: created=% client=% flag=%', row_created, row_client, row_flag;
  end if;
  raise notice 'PASS 2 future createdAt clamped to now and flagged';

  -- 3. Slight future skew inside the 15-minute grace: kept as claimed.
  insert into public.transactions (store_id, local_id, transaction_number, status, total, created_at)
  values (test_store_id, 's3-clamp-grace', 'S3-CLAMP-GRACE', 'completed', 1000, now() + interval '10 minutes')
  returning created_at, metadata ->> 'clockClamped'
  into row_created, row_flag;
  if row_created < now() + interval '9 minutes' or row_flag is not null then
    raise exception 'FAIL 3 grace: created=% flag=%', row_created, row_flag;
  end if;
  raise notice 'PASS 3 within-grace future time kept';

  -- 4. Stale clock (reset to epoch-ish / backdated): clamped to now-7d,
  --    flagged, original preserved.
  insert into public.transactions (store_id, local_id, transaction_number, status, total, created_at)
  values (test_store_id, 's3-clamp-stale', 'S3-CLAMP-STALE', 'completed', 1000, now() - interval '90 days')
  returning created_at, client_created_at, metadata ->> 'clockClamped'
  into row_created, row_client, row_flag;
  if row_created < now() - interval '7 days 1 minute'
     or row_created > now() - interval '6 days 23 hours'
     or row_flag <> 'stale'
     or row_client > now() - interval '89 days' then
    raise exception 'FAIL 4 stale: created=% client=% flag=%', row_created, row_client, row_flag;
  end if;
  raise notice 'PASS 4 stale createdAt clamped to now-7d and flagged';

  -- 5. Genuinely offline for 3 days: real business date kept.
  insert into public.transactions (store_id, local_id, transaction_number, status, total, created_at)
  values (test_store_id, 's3-clamp-offline', 'S3-CLAMP-OFFLINE', 'completed', 1000, now() - interval '3 days')
  returning created_at, metadata ->> 'clockClamped'
  into row_created, row_flag;
  if row_created > now() - interval '2 days 23 hours' or row_flag is not null then
    raise exception 'FAIL 5 offline: created=% flag=%', row_created, row_flag;
  end if;
  raise notice 'PASS 5 three-day offline sale keeps its date';

  -- 6. Payment paid_at bounded the same way.
  insert into public.payments (store_id, transaction_id, method, amount, status, paid_at)
  select test_store_id, id, 'cash', 1000, 'completed', now() + interval '2 days'
  from public.transactions where local_id = 's3-clamp-future'
  returning paid_at into paid;
  if paid > now() + interval '1 minute' then
    raise exception 'FAIL 6a payment future: paid_at=%', paid;
  end if;
  insert into public.payments (store_id, transaction_id, method, amount, status, paid_at)
  select test_store_id, id, 'cash', 1000, 'completed', now() - interval '30 days'
  from public.transactions where local_id = 's3-clamp-stale'
  returning paid_at into paid;
  if paid < now() - interval '7 days 1 minute' then
    raise exception 'FAIL 6b payment stale: paid_at=%', paid;
  end if;
  raise notice 'PASS 6 payment paid_at clamped both directions';

  -- 7. Skew probe returns server now.
  server_time := public.get_server_time();
  if server_time is null or abs(extract(epoch from (server_time - now()))) > 60 then
    raise exception 'FAIL 7 get_server_time: %', server_time;
  end if;
  raise notice 'PASS 7 get_server_time returns server now';

  raise notice 'sale_time_clamp_test: ALL PASS (rolling back fixtures)';
end;
$$;

rollback;
