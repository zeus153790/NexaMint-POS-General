# NexaMint Permission Matrix

| Capability | Super admin | Shop owner | Manager terminal | Cashier terminal |
| --- | --- | --- | --- | --- |
| Platform clients and module plans | Yes | No | No | No |
| Product catalog and stock | No, unless acting as owner | Yes | No | No |
| Sell on registered terminal | No | Owner workspace only | Assigned branch | Assigned branch |
| Open / hold orders | No | Yes | Assigned branch | Assigned branch |
| Complete an order | No | Existing checkout policy | Assigned branch + open shift | Assigned branch + open shift |
| Returns and discount approval | No | Reports/configuration only | Assigned branch + open shift | No |
| Expense categories, expenses, payments, recurring templates | No | Yes | No | No |
| P&L and financial history | No | Yes | No | No |
| Business calculator history and targets | No | Yes | No | No |
| Branches and staff PINs | No | Yes | No | No |

“Yes” always means the relevant store subscription module is enabled and the
server verifies the store and branch scope. The UI mirrors these rules but never
replaces server enforcement.
