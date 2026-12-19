import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, CircleAlert, Cloud, CloudOff, RotateCw, Trash2 } from "lucide-react";
import {
  clearSyncedTransactions,
  getQueuedCatalogOperations,
  getQueuedOpenOrders,
  getQueuedTransactions,
  type CatalogOperation
} from "../services/offlineQueue";
import { isSupabaseConfigured } from "../services/supabase";
import { syncQueuedTransactions, type SyncResult } from "../services/syncService";
import { usePOSStore } from "../stores/posStore";
import type { OpenOrder, POSTransaction } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

export function OfflineSyncPanel() {
  const [transactions, setTransactions] = useState<POSTransaction[]>([]);
  const [catalogOperations, setCatalogOperations] = useState<CatalogOperation[]>([]);
  const [openOrders, setOpenOrders] = useState<OpenOrder[]>([]);
  const [syncResult, setSyncResult] = useState<SyncResult | null>(null);
  const [loading, setLoading] = useState(false);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const clients = usePOSStore((state) => state.clients);
  const activeStoreId = useMemo(
    () => clients.find((client) => client.id === activeClientId)?.storeId ?? activeClientId,
    [activeClientId, clients]
  );

  const loadTransactions = useCallback(async () => {
    const [queued, catalogQueue, orderQueue] = await Promise.all([
      getQueuedTransactions(activeStoreId),
      getQueuedCatalogOperations(activeStoreId),
      getQueuedOpenOrders(activeStoreId)
    ]);
    setTransactions(queued.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    setCatalogOperations(catalogQueue);
    setOpenOrders(orderQueue);
  }, [activeStoreId]);

  useEffect(() => {
    void loadTransactions();
  }, [loadTransactions]);

  useEffect(() => {
    const refresh = () => void loadTransactions();
    window.addEventListener("focus", refresh);
    window.addEventListener("nexamint:offline-queue-changed", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("nexamint:offline-queue-changed", refresh);
    };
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

  const unsyncedSales = transactions.filter((transaction) => transaction.syncStatus !== "synced");
  const failedItems = [
    ...transactions.filter((transaction) => transaction.syncStatus === "failed"),
    ...catalogOperations.filter((operation) => operation.syncStatus === "failed")
  ].length;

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
          <RotateCw size={20} />
          <span>Held orders</span>
          <strong>{openOrders.filter((order) => order.status !== "completed" && order.status !== "cancelled" && order.syncStatus !== "synced").length}</strong>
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

      {(unsyncedSales.length > 0 || catalogOperations.length > 0 || openOrders.some((order) => order.syncStatus !== "synced" && order.status !== "cancelled" && order.status !== "completed")) && (
        <div className={`offline-attention ${failedItems > 0 ? "danger" : "info"}`}>
          <CircleAlert size={19} />
          <div>
            <strong>{failedItems > 0 ? "Sync needs attention" : "Work is safely stored on this device"}</strong>
            <span>
              {failedItems > 0
                ? "Review failed rows below, then use Sync now after the connection or account issue is fixed."
                : "Keep this device available until the queue is synced. Cash shifts cannot close while their sales remain queued."}
            </span>
          </div>
        </div>
      )}

      {syncResult && (
        <p className="sync-note">
          Sales: attempted {syncResult.attempted}, synced {syncResult.synced}, failed {syncResult.failed}
          {syncResult.deferred ? `, deferred ${syncResult.deferred}` : ""}
          {` · Catalog: attempted ${syncResult.catalogAttempted}, synced ${syncResult.catalogSynced}, failed ${syncResult.catalogFailed}`}
          {syncResult.openOrdersAttempted ? ` · Held orders: synced ${syncResult.openOrdersSynced ?? 0}, failed ${syncResult.openOrdersFailed ?? 0}` : ""}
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

      {openOrders.some((order) => order.syncStatus !== "synced" && order.status !== "cancelled" && order.status !== "completed") && (
        <div className="sync-list" aria-label="Held orders waiting to sync">
          {openOrders.filter((order) => order.syncStatus !== "synced" && order.status !== "cancelled" && order.status !== "completed").map((order) => (
            <article key={order.localId} className="sync-row">
              <div>
                <strong>{order.orderNumber}</strong>
                <span>{order.items.length} lines · {formatMoney(order.total)}</span>
              </div>
              <div><span>{order.syncError ?? "Waiting to sync"}</span></div>
              <span className={`sync-status ${order.syncStatus === "failed" ? "failed" : "queued"}`}>{order.syncStatus}</span>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
