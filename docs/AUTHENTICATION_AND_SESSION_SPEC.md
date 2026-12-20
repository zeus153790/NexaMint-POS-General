# Authentication and Session Specification

> Superseded by [auth-model.md](auth-model.md) for the current identity,
> terminal-session, JWT, and Realtime model. Kept for historical context.

## Identity Boundaries

- **Owner:** Supabase Auth identity, verified against the current platform-client
  profile through `get_current_platform_client`.
- **Cashier/manager:** PIN verified by `verify_cashier_pin`; the app receives a
  short-lived, store/branch/device-scoped terminal token.
- **Platform administrator:** Supabase Auth identity with server-controlled
  `app_metadata.role = super_admin`.
- **Terminal device:** separately registered device credential bound to a shop
  and branch. It does not identify a cashier until that cashier enters a PIN.

Cashier PIN authentication must never be converted into owner access by a
frontend role flag. Sensitive owner operations continue to require the current
Supabase user and server-side store membership checks.

## Lifecycle

1. Supabase Auth owns email/password verification, persistent browser session
   storage, token refresh, and explicit sign-out.
2. Zustand never persists `isUnlocked` or `sessionRole`. A browser refresh
   therefore returns to a locked screen.
3. If the owner explicitly opened the owner workspace before refresh, the app
   may use a non-secret local intent marker to offer/restore that workspace.
   The marker is not authorization. Restore must call Supabase `getUser()` and
   the owner-profile RPC; no valid authenticated owner profile means no restore.
4. The owner intent is cleared on explicit sign-out, owner-to-cashier handoff,
   failed identity validation, or a different account being loaded.
5. Cashier terminal tokens remain in tab-scoped `sessionStorage`, are checked
   for expiration client-side, and are independently validated by every server
   RPC. A cashier login signs out the broader Supabase owner session.
6. Explicit lock/sign-out clears the cashier token and Supabase session. No raw
   password, PIN, or service-role credential is persisted in the POS store.

## Session Safety

- A valid persisted owner session is equivalent to an active signed-in browser;
  shared tills should use cashier mode and explicitly sign out/hand off owner
  access before staff begin work.
- An expired or revoked owner session must fail server validation and return to
  the sign-in path. The UI must not trust the local owner intent marker.
- A terminal token is not an owner identity. It is constrained by store,
  branch, registered device, member, role, expiry, and revocation state in SQL.
- Platform-admin and owner accounts must not be silently interchanged.

## Current Verification Limits

The repository configures `persistSession` and `autoRefreshToken`, but does not
register a global `onAuthStateChange` listener. Owner restoration should be
validated using `getUser()` plus the current-owner RPC at application entry,
not by assuming cached Zustand state is authoritative. Safari and Chrome share
no browser-local session or terminal token by design.
