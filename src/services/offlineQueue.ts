import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { POSTransaction } from "../types/pos";

interface GeneralPOSDb extends DBSchema {
  transactions: {
    key: string;
    value: POSTransaction;
  };
}

const DB_NAME = "general-pos-offline";
const DB_VERSION = 1;
const TRANSACTION_STORE = "transactions";

let dbPromise: Promise<IDBPDatabase<GeneralPOSDb>> | null = null;

function getDb() {
  if (!dbPromise) {
    dbPromise = openDB<GeneralPOSDb>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(TRANSACTION_STORE)) {
          db.createObjectStore(TRANSACTION_STORE, { keyPath: "localId" });
        }
      }
    });
  }

  return dbPromise;
}

export async function queueTransaction(transaction: POSTransaction) {
  const db = await getDb();
  await db.put(TRANSACTION_STORE, transaction);
}

export async function getQueuedTransactions() {
  const db = await getDb();
  return db.getAll(TRANSACTION_STORE);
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
    serverId
  });
}

export async function updateTransactionSyncStatus(
  localId: string,
  syncStatus: POSTransaction["syncStatus"]
) {
  const db = await getDb();
  const existing = await db.get(TRANSACTION_STORE, localId);
  if (!existing) {
    return;
  }

  await db.put(TRANSACTION_STORE, {
    ...existing,
    syncStatus
  });
}

export async function clearSyncedTransactions() {
  const db = await getDb();
  const transactions = await db.getAll(TRANSACTION_STORE);
  await Promise.all(
    transactions
      .filter((transaction) => transaction.syncStatus === "synced")
      .map((transaction) => db.delete(TRANSACTION_STORE, transaction.localId))
  );
}
