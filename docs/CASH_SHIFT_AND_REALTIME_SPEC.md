# Cash Shift and Cross-Device State

## Current Shift Ownership

The persisted `cash_shifts` model contains store, branch, registered terminal
device, cashier/member, opening float, expected/count/variance, status, and
timestamps. A partial unique index prevents more than one open shift per
store/device. The active-shift RPC additionally matches branch and member.
Therefore a drawer shift is currently owned by the combination of terminal and
cashier, not by the cashier globally and not by the whole branch.

Two browsers registered as two terminals represent two physical drawers and
should not automatically share opening cash or sales. The owner's shift
dashboard can inspect authorized shifts for a branch; only the assigned
terminal closes its shift. Changing to shared-register semantics requires an
explicit business policy and database migration, not a UI-only synchronization
patch.

## Authoritative State and Refresh

- PostgreSQL and protected RPCs are authoritative for open/closed status and
  expected cash.
- The terminal panel reloads the active shift on mount, focus, reconnect, local
  sale/return/close events, and every 20 seconds while visible.
- The owner/manager dashboard reloads branch-authorized shift records using the
  same focus/reconnect/local-event/20-second policy.
- Browser events only request reconciliation; they do not establish that a
  database mutation succeeded.
- There is currently no Supabase Realtime subscription in source. Polling is
  the fallback and normal mechanism today, so an update may take up to 20
  seconds while a page remains visible.
- Async refreshes must not allow an older response to overwrite a newer one.

## Concurrency and Checkout

- Opening is protected by a database unique index and server-side identity
  checks.
- Close is authorized through the shift-bound terminal token and validates
  counted cash and outstanding queued sales in the client; the server remains
  authoritative for shift status.
- Sale recording validates the terminal, branch, shift ID, and open status on
  the server. Closed-shift retries may return an existing idempotent sale but
  may not create a new sale.
- Owners/managers can inspect shifts through a scoped RPC; terminal tokens only
  reveal permitted branch/device/member records.

## Realtime Upgrade Gate

Realtime is deferred until the database publication, RLS visibility, authorized
filter scope, reconnect behavior, and duplicate-subscription lifecycle are
reviewed together. Any Realtime payload must trigger a fresh RPC read; it is a
signal, not an authoritative shift record. Polling remains required for missed
events and browser sleep/wake.
