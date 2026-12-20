-- Rollback for 20261220000000_terminal_jwt_realtime.sql
--
-- Removes the broadcast triggers, the realtime.messages policy, the topic
-- helper, and the identity RPC. The POS keeps working throughout: clients
-- that cannot mint/join simply stay in polling mode. Also delete the
-- mint-terminal-session Edge Function (or its signing secrets) in the
-- dashboard if rolling back the whole feature; see docs/auth-model.md.

drop trigger if exists broadcast_pos_change on public.open_orders;
drop trigger if exists broadcast_pos_change on public.products;
drop trigger if exists broadcast_pos_change on public.branch_inventory;
drop trigger if exists broadcast_pos_change on public.cash_shifts;
drop function if exists app.broadcast_pos_change();

drop policy if exists "pos realtime broadcast read" on realtime.messages;
drop function if exists app.pos_realtime_topic_allowed(text);

drop function if exists public.get_terminal_session_identity(uuid, text);
