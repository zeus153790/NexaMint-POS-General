# NexaMint Open Order Queue Specification

## Scope

An open order is a branch-scoped, editable collection of intended items. It is
not a receipt, inventory movement, payment, or completed sale.

## States

| State | Meaning |
| --- | --- |
| `open` | Actively being built |
| `held` | Saved for later retail pickup |
| `preparing` | Optional restaurant workflow state |
| `ready` | Optional restaurant workflow state |
| `completed` | Linked once to a completed POS transaction |
| `cancelled` | Kept for audit, never sold |

## Integrity Rules

- Every order has a UUID, store ID, branch ID, local client ID, and version.
- A save requires the version last read by the editor. A mismatch returns a
  conflict instead of replacing another device's changes.
- Prices and costs are snapshots for operator context only; final checkout is
  revalidated by the existing protected transaction RPC.
- Stock is not reserved. Final checkout must still have enough branch stock.
- A completed order has exactly one linked transaction ID and cannot be edited.
- A local checkout attempt is not a server-completed order. Until the
  transaction RPC confirms the stable local transaction ID, keep the order
  visible as a non-resumable payment-pending item with its sync state/error.
- Retrying a checkout for a server-synced order must call the idempotent
  transaction RPC directly; do not save the completed order back to `open`.
  A device-only draft must sync as open first, then its transaction may sync.
- An order round records when items were added. The final receipt is one
  consolidated transaction receipt.
- A cancelled order remains in history with actor, time, and reason.
- Each saved edit is retained as an owner/manager-readable order event with
  before/after item and customer snapshots; event snapshots omit unit cost.
- Reopening an order starts a new item round. Round numbers remain visible in
  the register and are preserved in the order audit, while checkout remains a
  single transaction and receipt.

## Offline Behaviour

The client stores unsynced local drafts using a stable order ID. Sync uses that
ID and the expected version. When a conflict is returned, the client keeps the
local copy and shows the sync error. On the same branch, staff can explicitly
discard that device's changes and reload the saved server version; the choice
requires confirmation. Remote refreshes must never overwrite an unsynced local
copy before the staff member makes that choice.
