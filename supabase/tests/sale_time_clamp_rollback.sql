-- Rollback for 20261220120000_sale_time_clamp_received_at.sql
--
-- Removes the clamp triggers and the skew probe. The received_at /
-- client_created_at columns and index are left in place by default: they
-- are additive, harmless without the trigger (new rows just get NULL),
-- and dropping them would destroy the audit record of which sales were
-- clamped. Uncomment the last block only if the columns must go too.
-- Terminals tolerate get_server_time disappearing (skew check goes
-- silent), so rollback is safe before or after a frontend rollback.

begin;

drop trigger if exists transactions_clamp_client_time on public.transactions;
drop trigger if exists payments_clamp_client_time on public.payments;
drop function if exists public.clamp_transaction_client_time();
drop function if exists public.clamp_payment_client_time();
drop function if exists public.get_server_time();

commit;

-- Optional, destructive, not required for rollback:
-- alter table public.transactions drop column if exists received_at;
-- alter table public.transactions drop column if exists client_created_at;
-- drop index if exists public.transactions_store_received_at_idx;
