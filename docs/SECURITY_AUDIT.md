# Security Audit Snapshot

This is a static source/migration review, not a substitute for staging
cross-tenant penetration tests. No production secrets or data were accessed.

## Verified in Source

- The core migration enables RLS on core business tables; open-order tables
  also enable RLS and revoke direct browser table privileges.
- Sensitive operations are routed through security-definer RPCs with
  `search_path = public` and explicit `app.*` authorization helpers.
- Owner identity is Supabase Auth-backed. Cashiers use server-verified PINs and
  restricted terminal tokens. The client does not persist cashier PIN hashes.
- Transaction sync uses a stable local ID and a store-scoped uniqueness
  conflict path; checkout for an open order locks and updates the order in the
  same database transaction as sale recording.
- A source scan did not find a service-role key reference in `src`, `public`,
  `scripts`, `index.html`, or Vite config.

## Risks Requiring Staging Evidence

- Test separate owner accounts from separate stores against products,
  transactions, orders, shifts, branches, staff, expenses, and reports by
  modifying IDs directly. UI visibility is not evidence of RLS isolation.
- Test every security-definer function's authorization and branch checks,
  including function grants and historical wrappers after the full migration
  chain is applied.
- Review storage buckets and policies against the actual Supabase project;
  source-only counts do not establish complete production policy coverage.
- Registered terminal credentials are in browser `localStorage`, and cashier
  tokens are in tab-scoped `sessionStorage`. Their scope/expiry/revocation must
  be tested; same-origin script compromise remains an exposure to address with
  XSS prevention, CSP, and dependency hygiene.
- A persistent owner browser session is intentionally powerful. Shared tills
  must use explicit cashier handoff/sign-out; never restore an owner workspace
  based only on local storage.
- Validate error messages and logs do not expose credentials, PINs, SQL, or
  private row data. Do not log tokens or passwords.

## Release Rule

No permission, RLS, or production-readiness claim is considered PASS until the
two-store owner/cashier matrix, direct RPC denials, branch manipulation tests,
and live migration status have been verified in a non-production Supabase
project.
