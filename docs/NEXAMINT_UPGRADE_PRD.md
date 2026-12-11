# NexaMint POS Business Management Upgrade

## Status

Approved implementation scope for the next NexaMint POS release. This document
turns the submitted business-management PRD into an executable scope based on
the current React, Zustand, IndexedDB, Supabase, branch, terminal, and
cash-shift architecture.

## Product Outcome

NexaMint POS helps a shop owner answer five daily questions without exposing
financial information to cashiers:

1. What did we sell?
2. What inventory value is available now?
3. What gross profit did completed sales earn?
4. What operating costs were incurred?
5. What is the resulting operating and net profit?

## Included Release Scope

- Responsive inventory valuation and inventory-health reporting.
- Owner-only financial management: categories, incurred expenses, partial
  payments, whole-business costs, recurring templates, premises settings, and
  an immutable audit trail.
- Server-calculated accrual-style Profit and Loss reporting and safe CSV export.
- Branch-scoped open orders with hold, reopen, rounds, cancellation, optimistic
  version checks, and one-time checkout conversion.
- A Business Tools page: standard calculator, business calculators, private
  saved calculation history, and business targets.
- Explicit subscription modules for financial management, P&L, open orders,
  business calculator, and business targets.

## Explicit Boundaries

- Existing checkout, staff PIN, terminal, cash-shift, return, branch, inventory
  and offline-sales safeguards are retained.
- Orders do not reserve stock in this release. Stock is checked and deducted
  only by the existing server-authoritative checkout at final payment.
- Expense files/attachments, payroll, supplier payables, customer credit,
  depreciation, automatic wallet verification, and complete accounting-tax
  compliance remain separate workstreams. They are not represented as complete
  merely because a UI control exists.
- Financial records are online-first. The calculator is fully local, and open
  orders retain local draft support plus controlled remote synchronization.

## Release Definition

This is ready for a controlled staging or pilot release only after the database
migration, Edge Function module support, production build, security tests, and
physical-shop acceptance checks described in `NEXAMINT_TEST_PLAN.md` have been
completed. Code presence alone is not a production claim.
