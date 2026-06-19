import { useEffect, useState } from "react";
import { CheckCircle2, Cloud, CloudOff, RotateCw, Trash2 } from "lucide-react";
import { clearSyncedTransactions, getQueuedTransactions } from "../services/offlineQueue";
import { isSupabaseConfigured } from "../services/supabase";
import { syncQueuedTransactions, type SyncResult } from "../services/syncService";
import type { POSTransaction } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

export function OfflineSyncPanel() {
  const [transactions, setTransactions] = useState<POSTransaction[]>([]);
  const [syncResult, setSyncResult] = useState<SyncResult | null>(null);
  const [loading, setLoading] = useState(false);

  const loadTransactions = async () => {
    const queued = await getQueuedTransactions();
    setTransactions(queued.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  };

  useEffect(() => {
    loadTransactions();
  }, []);

  const sync = async () => {
    setLoading(true);
    try {
      setSyncResult(await syncQueuedTransactions());
      await loadTransactions();
    } finally {
      setLoading(false);
    }
  };

  const clearSynced = async () => {
    await clearSyncedTransactions();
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
          Attempted {syncResult.attempted}, synced {syncResult.synced}, failed {syncResult.failed}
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
    </section>
  );
}
