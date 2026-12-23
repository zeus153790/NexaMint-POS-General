-- Preflight for 20261224000000_security_hardening.sql (read-only).
-- Run in the Supabase SQL editor BEFORE the migration.
-- Expected:
--   * batch_c_applied = true (apply Batch A/B/C first if false)
--   * already_applied = false on first run (true = safe re-run)
--   * anon_return_cores = 2 before (the H3 hole), 0 after
--   * quick_add_raises_on_wrong_pin = true before (H2), false after
--   * queued_window_fresh = true before (H1), false after
select
  to_regprocedure('public.approve_terminal_manual_item(uuid,text,text,numeric)') is not null
    as batch_c_applied,
  to_regprocedure('public.lock_terminal_session(uuid,text)') is not null
    as already_applied,
  (select count(*) from unnest(array[
    'public.process_pos_return_base(uuid,uuid,jsonb,text,text,text)',
    'public.get_returnable_transaction_base(uuid,text,text)'
  ]) as fn
  where to_regprocedure(fn) is not null
    and has_function_privilege('anon', fn, 'execute'))
    as anon_return_cores,
  position('raise exception ''Manager PIN was not accepted for quick-add'';' in
    pg_get_functiondef('public.create_terminal_quick_product(uuid,text,text,jsonb)'::regprocedure)) > 0
    as quick_add_raises_on_wrong_pin,
  position('now() + interval ''15 minutes''' in
    pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)) > 0
    as queued_window_fresh;
