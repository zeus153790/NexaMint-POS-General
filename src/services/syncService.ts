import {
  deleteCatalogOperation,
  getQueuedCatalogOperations,
  getQueuedOpenOrders,
  getQueuedTransactions,
  markTransactionSynced,
  queueOpenOrder,
  updateCatalogOperationStatus,
  updateTransactionSyncStatus,
  type CatalogOperation
} from "./offlineQueue";
import {
  retireCounterInSupabase,
  receiveStockWithSupplierToSupabase,
  saveCounterToSupabase,
  saveInventoryMovementToSupabase,
  saveProductToSupabase,
  updateProductInSupabase
} from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";
import { getCashierTerminalSession } from "./terminalSession";
import { syncQueuedOpenOrders } from "./openOrderService";
import { isSyncableSaleStatus, statusAfterSyncFailure } from "./syncFailure";
import { recordCustomerRepayment, recordSupplierPayable, recordTerminalCustomerRepayment } from "./khaataService";
import { processPosReturn } from "./returnService";
import type { PaymentMethod } from "../types/pos";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SyncResult {
  attempted: number;
  synced: number;
  failed: number;
  deferred: number;
  catalogAttempted: number;
  catalogSynced: number;
  catalogFailed: number;
  openOrdersAttempted?: number;
  openOrdersSynced?: number;
  openOrdersFailed?: number;
  skippedReason?: string;
  lastError?: string;
}

interface CatalogSyncResult {
  attempted: number;
  synced: number;
  failed: number;
  skippedReason?: string;
  lastError?: string;
}

function errorFromCatalogResult(result: { error?: string; skippedReason?: string }) {
  return result.error ?? result.skippedReason;
}

function messageFromUnknown(error: unknown, fallback = "Unexpected sync error.") {
  return error instanceof Error && error.message ? error.message : fallback;
}

function announceRemoteSync() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("nexamint:remote-data-synced"));
  }
}

async function safelyUpdateCatalogOperationStatus(
  localId: string,
  syncStatus: CatalogOperation["syncStatus"],
  error?: string
) {
  try {
    await updateCatalogOperationStatus(localId, syncStatus, error);
  } catch {
    // The queue is local resilience infrastructure. Do not let one unavailable
    // IndexedDB write stop later operations from being attempted.
  }
}

async function safelyUpdateTransactionStatus(
  localId: string,
  syncStatus: "queued" | "syncing" | "synced" | "failed" | "dead_letter",
  syncError?: string
) {
  try {
    await updateTransactionSyncStatus(localId, syncStatus, syncError);
  } catch {
    // See the catalog equivalent above.
  }
}

async function syncCatalogOperation(operation: CatalogOperation) {
  switch (operation.operation) {
    case "product_create":
      return saveProductToSupabase(operation.payload);
    case "product_update":
      return updateProductInSupabase(operation.payload);
    case "inventory_movement":
      return saveInventoryMovementToSupabase(operation.payload);
    case "stock_receive":
      return receiveStockWithSupplierToSupabase(operation.payload);
    case "counter_upsert":
      return saveCounterToSupabase(operation.payload, operation.storeId);
    case "supplier_payable": {
      const result = await recordSupplierPayable({ storeId: operation.storeId, ...operation.payload });
      // Pre-migration the RPC is missing: keep the op queued (failed status
      // is retried by the normal sync loop) instead of dropping the debt.
      return result.unavailable ? { error: "Supplier payables need the U4a database migration." } : result;
    }
    case "customer_repayment": {
      const terminal = getCashierTerminalSession(operation.storeId);
      const result = terminal
        ? await recordTerminalCustomerRepayment({
            storeId: operation.storeId,
            terminalToken: terminal.token,
            ...operation.payload
          })
        : await recordCustomerRepayment({ storeId: operation.storeId, ...operation.payload });
      return result.unavailable ? { error: "Khaata repayments need the U4a database migration." } : result;
    }
    case "pos_return": {
      // Offline return (U4b): syncs only under a manager terminal session;
      // the clientReturnId makes retries idempotent server-side.
      const terminal = getCashierTerminalSession(operation.storeId);
      if (!terminal) return { error: "Queued return needs a manager terminal session to sync." };
      if (terminal.cashierRole !== "manager") {
        return { error: "Queued return needs a manager PIN session to sync." };
      }
      const result = await processPosReturn(
        operation.storeId,
        operation.payload.originalTransactionId,
        operation.payload.lines,
        operation.payload.refundMethod as Exclude<PaymentMethod, "split">,
        operation.payload.reason,
        terminal.token,
        operation.payload.clientReturnId
      );
      return result.transactionNumber ? {} : { error: result.error ?? result.skippedReason ?? "Return sync failed." };
    }
    case "counter_retire":
      return retireCounterInSupabase(
        operation.storeId,
        operation.payload.counterId,
        operation.payload.fallbackCounterId
      );
  }
}

export async function syncQueuedCatalogOperations(storeId?: string): Promise<CatalogSyncResult> {
  let queued: CatalogOperation[];
  try {
    queued = await getQueuedCatalogOperations(storeId);
  } catch (error) {
    return {
      attempted: 0,
      synced: 0,
      failed: 0,
      lastError: `Offline catalog queue is unavailable: ${messageFromUnknown(error)}`
    };
  }

  if (!isSupabaseConfigured || !supabase) {
    return {
      attempted: queued.length,
      synced: 0,
      failed: 0,
      skippedReason: "Supabase env is not configured yet"
    };
  }

  let session: Awaited<ReturnType<typeof supabase.auth.getSession>>["data"]["session"] | null = null;
  let sessionError: { message: string } | null = null;
  try {
    const result = await supabase.auth.getSession();
    session = result.data.session;
    sessionError = result.error;
  } catch (error) {
    sessionError = { message: messageFromUnknown(error) };
  }

  if (sessionError || !session) {
    // Khaata repayments taken at the till sync with the terminal session;
    // everything else still needs the owner account.
    const repayments = queued.filter(
      (operation) => operation.operation === "customer_repayment" || operation.operation === "pos_return"
    );
    if (!repayments.length || !getCashierTerminalSession(storeId)) {
      return {
        attempted: queued.length,
        synced: 0,
        failed: 0,
        skippedReason: "Sign in with the client's owner account before syncing catalog changes."
      };
    }
    queued = repayments;
  }

  let synced = 0;
  let failed = 0;
  let lastError: string | undefined;

  for (const operation of queued) {
    try {
      await safelyUpdateCatalogOperationStatus(operation.localId, "syncing");
      const result = await syncCatalogOperation(operation);
      const error = errorFromCatalogResult(result);

      if (error) {
        failed += 1;
        lastError = error;
        await safelyUpdateCatalogOperationStatus(operation.localId, "failed", error);
        continue;
      }

      synced += 1;
      await deleteCatalogOperation(operation.localId);
    } catch (error) {
      failed += 1;
      lastError = messageFromUnknown(error);
      await safelyUpdateCatalogOperationStatus(operation.localId, "failed", lastError);
    }
  }

  if (synced > 0) {
    announceRemoteSync();
  }

  return { attempted: queued.length, synced, failed, lastError };
}

export async function syncQueuedTransactions(storeId?: string): Promise<SyncResult> {
  let initiallyQueuedCatalog: CatalogOperation[];
  try {
    initiallyQueuedCatalog = await getQueuedCatalogOperations(storeId);
  } catch (error) {
    return {
      attempted: 0,
      synced: 0,
      failed: 0,
      deferred: 0,
      catalogAttempted: 0,
      catalogSynced: 0,
      catalogFailed: 0,
      lastError: `Offline queue is unavailable: ${messageFromUnknown(error)}`
    };
  }
  const catalogResult: CatalogSyncResult = initiallyQueuedCatalog.length
    ? await syncQueuedCatalogOperations(storeId)
    : { attempted: 0, synced: 0, failed: 0 };
  const openOrderResult = await syncQueuedOpenOrders(storeId);
  let remainingCatalogOperations: CatalogOperation[];
  let queued: Awaited<ReturnType<typeof getQueuedTransactions>>;
  try {
    [remainingCatalogOperations, queued] = await Promise.all([
      getQueuedCatalogOperations(storeId),
      getQueuedTransactions(storeId)
    ]);
  } catch (error) {
    return {
      attempted: 0,
      synced: 0,
      failed: 0,
      deferred: 0,
      catalogAttempted: catalogResult.attempted,
      catalogSynced: catalogResult.synced,
      catalogFailed: catalogResult.failed,
      openOrdersAttempted: openOrderResult.attempted,
      openOrdersSynced: openOrderResult.synced,
      openOrdersFailed: openOrderResult.failed,
      lastError: `Offline queue is unavailable: ${messageFromUnknown(error)}`
    };
  }
  const pendingProductIds = new Set(
    remainingCatalogOperations
      .filter((operation) => operation.operation === "product_create")
      .map((operation) => operation.payload.id)
  );
  let queuedOpenOrders: Awaited<ReturnType<typeof getQueuedOpenOrders>> = [];
  try {
    queuedOpenOrders = await getQueuedOpenOrders(storeId);
  } catch (error) {
    return {
      attempted: queued.length,
      synced: 0,
      failed: 0,
      deferred: queued.length,
      catalogAttempted: catalogResult.attempted,
      catalogSynced: catalogResult.synced,
      catalogFailed: catalogResult.failed,
      openOrdersAttempted: openOrderResult.attempted,
      openOrdersSynced: openOrderResult.synced,
      openOrdersFailed: openOrderResult.failed,
      lastError: `Open-order queue is unavailable: ${messageFromUnknown(error)}`
    };
  }
  const orderByAnyId = new Map<string, (typeof queuedOpenOrders)[number]>();
  for (const order of queuedOpenOrders) {
    orderByAnyId.set(order.id, order);
    orderByAnyId.set(order.localId, order);
  }
  // Dead-lettered sales failed server validation permanently; automatic
  // sync skips them until a manager retries or discards them in the
  // Offline panel (see syncFailure.ts).
  queued = queued.filter((transaction) => isSyncableSaleStatus(transaction.syncStatus));
  const terminalSession = getCashierTerminalSession(storeId);
  // Owner sales (Batch C) sync under the owner's authenticated session
  // with no terminal token; cashier sales keep requiring their terminal.
  // Neither identity is ever borrowed for the other.
  let ownerAuthenticated = false;
  if (isSupabaseConfigured && supabase && queued.some((transaction) => transaction.sellerRole === "owner")) {
    try {
      const { data } = await supabase.auth.getSession();
      ownerAuthenticated = Boolean(data.session);
    } catch {
      ownerAuthenticated = false;
    }
  }
  const deferredTransactions = queued.filter((transaction) =>
    transaction.items.some((item) => pendingProductIds.has(item.productId)) ||
    Boolean(
      transaction.sellerRole !== "owner" &&
        transaction.branchId && terminalSession?.branchId && transaction.branchId !== terminalSession.branchId
    ) ||
    Boolean(transaction.sellerRole === "owner" && !ownerAuthenticated) ||
    Boolean(transaction.sellerRole !== "owner" && !terminalSession) ||
    Boolean(transaction.openOrderId && orderByAnyId.get(transaction.openOrderId)?.syncStatus !== "synced")
  );
  const syncableTransactions = queued.filter((transaction) => !deferredTransactions.includes(transaction));

  if (!isSupabaseConfigured || !supabase) {
    return {
      attempted: queued.length,
      synced: 0,
      failed: 0,
      deferred: deferredTransactions.length,
      catalogAttempted: catalogResult.attempted,
      catalogSynced: catalogResult.synced,
      catalogFailed: catalogResult.failed,
      skippedReason: "Supabase env is not configured yet"
    };
  }

  if (!terminalSession && !ownerAuthenticated) {
    return {
      attempted: queued.length,
      synced: 0,
      failed: 0,
      deferred: deferredTransactions.length,
      catalogAttempted: catalogResult.attempted,
      catalogSynced: catalogResult.synced,
      catalogFailed: catalogResult.failed,
      skippedReason: "Sales sync requires the registered terminal's cashier or manager PIN session, or the owner account for owner sales."
    };
  }

  let synced = 0;
  let failed = 0;
  let lastError: string | undefined;

  for (const transaction of syncableTransactions) {
    try {
      await safelyUpdateTransactionStatus(transaction.localId, "syncing");

      if (!uuidPattern.test(transaction.storeId)) {
        failed += 1;
        lastError = "This sale belongs to a local-only client. Provision the client in Supabase before syncing.";
        await safelyUpdateTransactionStatus(transaction.localId, statusAfterSyncFailure(lastError), lastError);
        continue;
      }

      const { data, error } = await supabase.rpc("record_offline_transaction", {
        transaction_payload: {
          ...transaction,
          openOrderId: transaction.openOrderId
            ? orderByAnyId.get(transaction.openOrderId)?.id ?? transaction.openOrderId
            : undefined
        },
        terminal_token: transaction.sellerRole === "owner" ? null : terminalSession?.token ?? null
      });

      if (error || !data) {
        failed += 1;
        lastError = error?.message ?? "Supabase did not return a transaction id.";
        await safelyUpdateTransactionStatus(transaction.localId, statusAfterSyncFailure(lastError), lastError);
        continue;
      }

      synced += 1;
      await markTransactionSynced(transaction.localId, String(data));
      if (transaction.openOrderId) {
        const relatedOrder = orderByAnyId.get(transaction.openOrderId);
        if (relatedOrder) {
          const completedOrder = { ...relatedOrder, status: "completed" as const, updatedAt: new Date().toISOString() };
          await queueOpenOrder(completedOrder);
        }
      }
    } catch (error) {
      failed += 1;
      lastError = messageFromUnknown(error);
      await safelyUpdateTransactionStatus(transaction.localId, statusAfterSyncFailure(lastError), lastError);
    }
  }

  const result = {
    attempted: queued.length,
    synced,
    failed,
    deferred: deferredTransactions.length,
    catalogAttempted: catalogResult.attempted,
    catalogSynced: catalogResult.synced,
    catalogFailed: catalogResult.failed,
    openOrdersAttempted: openOrderResult.attempted,
    openOrdersSynced: openOrderResult.synced,
    openOrdersFailed: openOrderResult.failed,
    skippedReason: catalogResult.attempted ? catalogResult.skippedReason : undefined,
    lastError: lastError ?? catalogResult.lastError ?? openOrderResult.lastError
  };

  if (result.synced > 0 || result.catalogSynced > 0) {
    announceRemoteSync();
  }

  return result;
}

/**
 * Auto-retry pacing for failed queue syncs (audit section 8): a router
 * that is up while the ISP is down keeps navigator.onLine true, so the
 * "online" event never fires again and failed sales used to sit until a
 * human tapped Sync now. First retry after 60s, doubling per consecutive
 * failed round, capped at 5 minutes so a poison entry (validation error
 * that will never pass) costs at most one attempt per 5 minutes while
 * the terminal is visible. A round with no failures resets the count.
 */
export const SYNC_RETRY_BASE_MS = 60_000;
export const SYNC_RETRY_MAX_MS = 5 * 60_000;

export function nextSyncRetryDelayMs(consecutiveFailedRounds: number): number {
  const rounds = Math.max(1, Math.floor(consecutiveFailedRounds));
  return Math.min(SYNC_RETRY_BASE_MS * 2 ** (rounds - 1), SYNC_RETRY_MAX_MS);
}

/** True when a sync round left work that a timed retry could clear. */
export function syncResultNeedsRetry(result: SyncResult): boolean {
  return result.failed > 0 || result.catalogFailed > 0 || (result.openOrdersFailed ?? 0) > 0;
}
