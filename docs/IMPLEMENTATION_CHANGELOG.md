# Reliability Audit Implementation Changelog

Date: 2026-12-11

## Changed in the workspace

- Kept resumed held orders visible as a non-resumable payment-pending row until
  their queued transaction has a confirmed synced status. This also applies
  when the remote order-list request fails. Pending rows cannot be cancelled,
  reloaded as open, or resumed for a second payment.
- Prevented retry synchronization from reopening a server-backed order whose
  checkout is already owned by the idempotent transaction RPC. Local-only held
  orders still synchronize before their sale is submitted.
- Restored the explicitly selected owner workspace after refresh only after
  Supabase validates the existing user and linked shop. The intent marker is
  per browser tab and does not grant access by itself.
- Cleared the owner workspace on sign-out or cashier handoff and removed the
  cashier held-order queue from owner navigation.
- Ignored stale cash-shift refresh responses and surfaced refresh errors while
  retaining polling and focus/online reconciliation.
- Added targeted unit coverage for payment-pending order visibility and retry
  behavior; documented remaining security and operational verification.

## Not performed

- No production deployment, Supabase login, remote migration, production data
  change, or production smoke test was run.
- Existing uncommitted migration and business-financial work was preserved.
- Cross-browser, two-store isolation, device concurrency, and real payment
  acceptance remain staging tests and are not certified by local checks.
