import { getQueuedTransactions, markTransactionSynced, updateTransactionSyncStatus } from "./offlineQueue";
import { isSupabaseConfigured, supabase } from "./supabase";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SyncResult {
  attempted: number;
  synced: number;
  failed: number;
  skippedReason?: string;
  lastError?: string;
}

export async function syncQueuedTransactions(): Promise<SyncResult> {
  const queued = (await getQueuedTransactions()).filter((transaction) => transaction.syncStatus !== "synced");

  if (!isSupabaseConfigured || !supabase) {
    return {
      attempted: queued.length,
      synced: 0,
      failed: 0,
      skippedReason: "Supabase env is not configured yet"
    };
  }

  const {
    data: { session },
    error: sessionError
  } = await supabase.auth.getSession();

  if (sessionError || !session) {
    return {
      attempted: queued.length,
      synced: 0,
      failed: 0,
      skippedReason: "Sign in with the client's owner account before syncing Supabase sales."
    };
  }

  let synced = 0;
  let failed = 0;
  let lastError: string | undefined;

  for (const transaction of queued) {
    await updateTransactionSyncStatus(transaction.localId, "syncing");

    if (!uuidPattern.test(transaction.storeId)) {
      failed += 1;
      lastError = "This sale belongs to a local-only client. Provision the client in Supabase before syncing.";
      await updateTransactionSyncStatus(transaction.localId, "failed");
      continue;
    }

    const { data, error } = await supabase.rpc("record_offline_transaction", {
      transaction_payload: transaction
    });

    if (error || !data) {
      failed += 1;
      lastError = error?.message ?? "Supabase did not return a transaction id.";
      await updateTransactionSyncStatus(transaction.localId, "failed");
      continue;
    }

    synced += 1;
    await markTransactionSynced(transaction.localId, String(data));
  }

  return {
    attempted: queued.length,
    synced,
    failed,
    lastError
  };
}
