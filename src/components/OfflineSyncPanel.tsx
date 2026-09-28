import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, Cloud, CloudOff, RotateCw, Trash2 } from "lucide-react";
import {
  clearSyncedTransactions,
  getQueuedCatalogOperations,
  getQueuedTransactions,
  type CatalogOperation
} from "../services/offlineQueue";
import { isSupabaseConfigured } from "../services/supabase";
import { syncQueuedTransactions, type SyncResult } from "../services/syncService";
import { usePOSStore } from "../stores/posStore";
import type { POSTransaction } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

export function OfflineSyncPanel() {
  const [transactions, setTransactions] = useState<POSTransaction[]>([]);
  const [catalogOperations, setCatalogOperations] = useState<CatalogOperation[]>([]);
  const [syncResult, setSyncResult] = useState<SyncResult | null>(null);
  const [loading, setLoading] = useState(false);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const clients = usePOSStore((state) => state.clients);
  const activeStoreId = useMemo(
    () => clients.find((client) => client.id === activeClientId)?.storeId ?? activeClientId,
    [activeClientId, clients]
  );

  const loadTransactions = useCallback(async () => {
    const [queued, catalogQueue] = await Promise.all([
      getQueuedTransactions(activeStoreId),
      getQueuedCatalogOperations(activeStoreId)
    ]);
    setTransactions(queued.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    setCatalogOperations(catalogQueue);
  }, [activeStoreId]);

  useEffect(() => {
    void loadTransactions();
  }, [loadTransactions]);

  const sync = async () => {
    setLoading(true);
    try {
      setSyncResult(await syncQueuedTransactions(activeStoreId));
      await loadTransactions();
    } finally {
      setLoading(false);
    }
  };

  const clearSynced = async () => {
    await clearSyncedTransactions(activeStoreId);
    await loadTransactions();
  };

  return (
    <section className="offline-shell">
      <div className="offline-summary">
        <div>
          <CloudOff size={20} />
          <span>Queued sales</span>
          <strong>{transactions.filter((transaction) => transaction.syncStatus !== "synced").length}</strong>
        </div>
        <div>
          <CheckCircle2 size={20} />
          <span>Synced</span>
          <strong>{transactions.filter((transaction) => transaction.syncStatus === "synced").length}</strong>
        </div>
        <div>
          <RotateCw size={20} />
          <span>Catalog changes</span>
          <strong>{catalogOperations.length}</strong>
        </div>
        <div>
          <Cloud size={20} />
          <span>Backend</span>
          <strong>{isSupabaseConfigured ? "Ready" : "Local"}</strong>
        </div>
      </div>

      <div className="sync-actions">
        <button type="button" onClick={sync} disabled={loading}>
          <RotateCw size={18} />
          Sync now
        </button>
        <button type="button" onClick={clearSynced}>
          <Trash2 size={18} />
          Clear synced
        </button>
      </div>

      {syncResult && (
        <p className="sync-note">
          Sales: attempted {syncResult.attempted}, synced {syncResult.synced}, failed {syncResult.failed}
          {syncResult.deferred ? `, deferred ${syncResult.deferred}` : ""}
          {` · Catalog: attempted ${syncResult.catalogAttempted}, synced ${syncResult.catalogSynced}, failed ${syncResult.catalogFailed}`}
          {syncResult.skippedReason ? ` · ${syncResult.skippedReason}` : ""}
          {syncResult.lastError ? ` · ${syncResult.lastError}` : ""}
        </p>
      )}

      <div className="sync-list">
        {transactions.length === 0 && <p className="empty-state">No offline sales yet.</p>}
        {transactions.map((transaction) => (
          <article key={transaction.localId} className="sync-row">
            <div>
              <strong>{transaction.transactionNumber}</strong>
              <span>{formatDateTime(transaction.createdAt)}</span>
            </div>
            <div>
              <span>{transaction.items.length} items</span>
              <strong>{formatMoney(transaction.totals.total)}</strong>
            </div>
            <span className={`sync-status ${transaction.syncStatus}`}>{transaction.syncStatus}</span>
          </article>
        ))}
      </div>

      {catalogOperations.length > 0 && (
        <div className="sync-list" aria-label="Queued catalog changes">
          {catalogOperations.map((operation) => (
            <article key={operation.localId} className="sync-row">
              <div>
                <strong>{operation.operation.replace(/_/g, " ")}</strong>
                <span>{formatDateTime(operation.createdAt)}</span>
              </div>
              <div>
                <span>{operation.error ?? "Waiting to sync"}</span>
              </div>
              <span className={`sync-status ${operation.syncStatus}`}>{operation.syncStatus}</span>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
