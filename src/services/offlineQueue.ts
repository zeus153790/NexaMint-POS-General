import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { Counter, InventoryMovement, OpenOrder, POSTransaction, Product } from "../types/pos";

export type CatalogOperation =
  | {
      localId: string;
      storeId: string;
      operation: "product_create";
      payload: Product;
      createdAt: string;
      syncStatus: "queued" | "syncing" | "failed";
      error?: string;
    }
  | {
      localId: string;
      storeId: string;
      operation: "product_update";
      payload: Product;
      createdAt: string;
      syncStatus: "queued" | "syncing" | "failed";
      error?: string;
    }
  | {
      localId: string;
      storeId: string;
      operation: "inventory_movement";
      payload: InventoryMovement;
      createdAt: string;
      syncStatus: "queued" | "syncing" | "failed";
      error?: string;
    }
  | {
      localId: string;
      storeId: string;
      operation: "stock_receive";
      payload: InventoryMovement;
      createdAt: string;
      syncStatus: "queued" | "syncing" | "failed";
      error?: string;
    }
  | {
      localId: string;
      storeId: string;
      operation: "counter_upsert";
      payload: Counter;
      createdAt: string;
      syncStatus: "queued" | "syncing" | "failed";
      error?: string;
    }
  | {
      localId: string;
      storeId: string;
      operation: "supplier_payable";
      payload: {
        supplierId: string;
        amount: number;
        paidNow?: number;
        paidMethod?: string;
        dueDate?: string;
        reference?: string;
        note?: string;
        clientEntryId: string;
      };
      createdAt: string;
      syncStatus: "queued" | "syncing" | "failed";
      error?: string;
    }
  | {
      localId: string;
      storeId: string;
      operation: "customer_repayment";
      payload: {
        customerId: string;
        amount: number;
        method: string;
        reference?: string;
        clientEntryId: string;
      };
      createdAt: string;
      syncStatus: "queued" | "syncing" | "failed";
      error?: string;
    }
  | {
      localId: string;
      storeId: string;
      operation: "pos_return";
      payload: {
        originalTransactionId: string;
        receiptNumber: string;
        lines: Array<{ originalTransactionItemId: string; quantity: number; restock: boolean }>;
        refundMethod: string;
        reason: string;
        clientReturnId: string;
        estimatedRefund: number;
      };
      createdAt: string;
      syncStatus: "queued" | "syncing" | "failed";
      error?: string;
    }
  | {
      localId: string;
      storeId: string;
      operation: "counter_retire";
      payload: { counterId: string; fallbackCounterId: string };
      createdAt: string;
      syncStatus: "queued" | "syncing" | "failed";
      error?: string;
    };

interface GeneralPOSDb extends DBSchema {
  transactions: {
    key: string;
    value: POSTransaction;
  };
  catalogOperations: {
    key: string;
    value: CatalogOperation;
  };
  openOrders: {
    key: string;
    value: OpenOrder;
  };
}

const DB_NAME = "general-pos-offline";
const DB_VERSION = 3;
const TRANSACTION_STORE = "transactions";
const CATALOG_OPERATION_STORE = "catalogOperations";
const OPEN_ORDER_STORE = "openOrders";

let dbPromise: Promise<IDBPDatabase<GeneralPOSDb>> | null = null;
let lastCatalogOperationTimestamp = 0;

function notifyQueueChange() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("nexamint:offline-queue-changed"));
  }
}

function getDb() {
  if (!dbPromise) {
    dbPromise = openDB<GeneralPOSDb>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(TRANSACTION_STORE)) {
          db.createObjectStore(TRANSACTION_STORE, { keyPath: "localId" });
        }
        if (!db.objectStoreNames.contains(CATALOG_OPERATION_STORE)) {
          db.createObjectStore(CATALOG_OPERATION_STORE, { keyPath: "localId" });
        }
        if (!db.objectStoreNames.contains(OPEN_ORDER_STORE)) {
          db.createObjectStore(OPEN_ORDER_STORE, { keyPath: "localId" });
        }
      }
    });
  }

  return dbPromise;
}

export async function queueTransaction(transaction: POSTransaction) {
  const db = await getDb();
  await db.put(TRANSACTION_STORE, transaction);
  notifyQueueChange();
}

export async function getQueuedTransactions(storeId?: string) {
  const db = await getDb();
  const transactions = await db.getAll(TRANSACTION_STORE);
  return transactions
    .filter((transaction) => !storeId || transaction.storeId === storeId)
    .sort(
      (first, second) =>
        first.createdAt.localeCompare(second.createdAt) || first.localId.localeCompare(second.localId)
    );
}

export async function markTransactionSynced(localId: string, serverId: string) {
  const db = await getDb();
  const existing = await db.get(TRANSACTION_STORE, localId);
  if (!existing) {
    return;
  }

  await db.put(TRANSACTION_STORE, {
    ...existing,
    syncStatus: "synced",
    syncError: undefined,
    serverId
  });
  notifyQueueChange();
}

export async function updateTransactionSyncStatus(
  localId: string,
  syncStatus: POSTransaction["syncStatus"],
  syncError?: string
) {
  const db = await getDb();
  const existing = await db.get(TRANSACTION_STORE, localId);
  if (!existing) {
    return;
  }

  await db.put(TRANSACTION_STORE, {
    ...existing,
    syncStatus,
    syncError
  });
  notifyQueueChange();
}

export async function deleteTransaction(localId: string) {
  const db = await getDb();
  await db.delete(TRANSACTION_STORE, localId);
  notifyQueueChange();
}

export async function queueOpenOrder(order: OpenOrder, notify = true) {
  const db = await getDb();
  await db.put(OPEN_ORDER_STORE, order);
  if (notify) notifyQueueChange();
}

export async function getQueuedOpenOrders(storeId?: string) {
  const db = await getDb();
  const orders = await db.getAll(OPEN_ORDER_STORE);
  return orders
    .filter((order) => !storeId || order.storeId === storeId)
    .sort((first, second) => second.updatedAt.localeCompare(first.updatedAt));
}

export async function getQueuedOpenOrder(localId: string) {
  const db = await getDb();
  return db.get(OPEN_ORDER_STORE, localId);
}

export async function deleteQueuedOpenOrder(localId: string) {
  const db = await getDb();
  await db.delete(OPEN_ORDER_STORE, localId);
  notifyQueueChange();
}

export async function clearSyncedTransactions(storeId?: string) {
  const db = await getDb();
  const transactions = await db.getAll(TRANSACTION_STORE);
  await Promise.all(
    transactions
      .filter((transaction) => transaction.syncStatus === "synced" && (!storeId || transaction.storeId === storeId))
      .map((transaction) => db.delete(TRANSACTION_STORE, transaction.localId))
  );
  notifyQueueChange();
}

export async function queueCatalogOperation(operation: CatalogOperation) {
  const db = await getDb();
  // IndexedDB returns records by key, not insertion order. Preserve a strictly
  // increasing timestamp so a just-created product always syncs before a fast
  // follow-up edit or inventory movement made while offline.
  const requestedTimestamp = Date.parse(operation.createdAt);
  const nextTimestamp = Math.max(
    Number.isFinite(requestedTimestamp) ? requestedTimestamp : Date.now(),
    lastCatalogOperationTimestamp + 1
  );
  lastCatalogOperationTimestamp = nextTimestamp;

  await db.put(CATALOG_OPERATION_STORE, {
    ...operation,
    createdAt: new Date(nextTimestamp).toISOString()
  });
  notifyQueueChange();
}

export async function getQueuedCatalogOperations(storeId?: string) {
  const db = await getDb();
  const operations = await db.getAll(CATALOG_OPERATION_STORE);
  return operations
    .filter((operation) => !storeId || operation.storeId === storeId)
    .sort(
      (first, second) =>
        first.createdAt.localeCompare(second.createdAt) || first.localId.localeCompare(second.localId)
    );
}

export async function updateCatalogOperationStatus(
  localId: string,
  syncStatus: CatalogOperation["syncStatus"],
  error?: string
) {
  const db = await getDb();
  const existing = await db.get(CATALOG_OPERATION_STORE, localId);
  if (!existing) {
    return;
  }

  await db.put(CATALOG_OPERATION_STORE, {
    ...existing,
    syncStatus,
    error
  });
  notifyQueueChange();
}

export async function deleteCatalogOperation(localId: string) {
  const db = await getDb();
  await db.delete(CATALOG_OPERATION_STORE, localId);
  notifyQueueChange();
}
