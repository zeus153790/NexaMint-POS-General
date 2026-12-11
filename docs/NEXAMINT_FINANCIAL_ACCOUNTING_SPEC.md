# NexaMint Financial Accounting Specification

## Principles

1. A stock purchase is inventory, not an operating expense by default.
2. COGS comes from the cost snapshot captured when stock is sold.
3. A completed return reverses recognized sales and COGS through its linked
   negative transaction.
4. An expense is recognized on its incurred date; a payment is a separate cash
   movement.
5. A whole-business expense is counted once and remains unallocated unless the
   owner deliberately adds an allocation rule in a later release.
6. Targets and calculator scenarios are analytical only.

## Profit and Loss Formula

```text
Net sales revenue = completed sales and returns (net of discounts)
COGS              = recognized transaction line cost, including return reversals
Gross profit      = net sales revenue - COGS
Operating expense = active incurred operating expenses in the selected period
Operating profit  = gross profit - operating expense
Net profit        = operating profit + other income - other expense
```

Percentages return `0` when their denominator is zero or negative. A report
never substitutes inventory retail value for realized revenue or profit.

## Expense Lifecycle

```text
draft/open -> partially_paid -> paid
                   \-> voided
```

- `amount` is the recognized incurred value.
- `paid_amount` is the sum of immutable payment rows.
- `outstanding_amount = amount - paid_amount`.
- Payments cannot exceed the active outstanding amount.
- A void stops the expense from contributing to P&L but preserves audit data.
- Rent cannot be recorded against owned or provided premises. No premises type
  creates an expense automatically.

## Branch Scope

- A branch expense carries a valid branch ID for the same store.
- A whole-business expense carries no branch ID and appears exactly once in the
  all-business P&L view.
- Branch P&L shows direct branch expense and separately labels unallocated
  whole-business costs. It does not duplicate them.

## Cash Reporting

Actual cash/wallet movement is calculated from payment records, not from
expense recognition. A partial payment affects cash reporting by its payment
amount while P&L already recognizes the full incurred expense.

## Audit Expectations

Creating, editing, paying, voiding, generating a recurring expense, changing
premises configuration, and saving an order cancellation create traceable audit
rows. Corrections are represented by a void or a new adjustment; records are
not silently removed.
