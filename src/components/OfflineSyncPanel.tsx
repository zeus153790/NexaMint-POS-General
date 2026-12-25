import { useLiveRefresh } from "../hooks/useLiveRefresh";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, CircleAlert, Cloud, CloudOff, Printer, RotateCw, Trash2 } from "lucide-react";
import {
  clearSyncedTransactions,
  deleteTransaction,
  getQueuedCatalogOperations,
  getQueuedOpenOrders,
  getQueuedTransactions,
  updateTransactionSyncStatus,
  type CatalogOperation
} from "../services/offlineQueue";
import { canDiscardSale, canRetrySale } from "../services/syncFailure";
import { getCashierTerminalSession } from "../services/terminalSession";
import { isSupabaseConfigured } from "../services/supabase";
import { printReceipt } from "../services/receiptPrinter";
import { getReceiptSettings } from "../services/receiptSettings";
import { syncQueuedTransactions, type SyncResult } from "../services/syncService";
import { usePOSStore } from "../stores/posStore";
import type { OpenOrder, POSTransaction } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";
import { useT, type Translator } from "../i18n/language";
import { ReprintConfirmModal } from "./ReprintConfirmModal";
import { SyncBar } from "./motion";

function syncStatusLabel(status: string, t: Translator) {
  return status === "queued" ? t("sync.statusQueued") : status === "synced" ? t("sync.statusSynced") : status === "failed" ? t("sync.statusFailed") : status === "dead_letter" ? t("sync.statusDeadLetter") : status === "local" ? t("sync.statusLocal") : status;
}

export function OfflineSyncPanel() {
  const t = useT();
  const [transactions, setTransactions] = useState<POSTransaction[]>([]);
  const [catalogOperations, setCatalogOperations] = useState<CatalogOperation[]>([]);
  const [openOrders, setOpenOrders] = useState<OpenOrder[]>([]);
  const [syncResult, setSyncResult] = useState<SyncResult | null>(null);
  const [loading, setLoading] = useState(false);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const [reprintError, setReprintError] = useState("");
  const [pendingReprint, setPendingReprint] = useState<POSTransaction | null>(null);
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

  useLiveRefresh(loadTransactions, { intervalMs: 10000, runImmediately: false });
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

  // Reprint any sale still on this device (queued or synced), marked as a
  // copy, using the terminal's current receipt settings.
  const reprint = async (transaction: POSTransaction) => {
    setPendingReprint(null);
    setReprintError("");
    try {
      await printReceipt(transaction, getReceiptSettings(activeStoreId), { reprint: true });
    } catch (error) {
      setReprintError(
        t("sync.reprintFailed", { message: error instanceof Error ? error.message : t("pay.printFailed") })
      );
    }
  };

  const clearSynced = async () => {
    await clearSyncedTransactions(activeStoreId);
    await loadTransactions();
  };

  // Discarding deletes the only record of a sale that never reached the
  // server, so it is a manager/owner decision, never a cashier shortcut
  // around a blocked shift close.
  const canDiscard =
    sessionRole === "shop_owner" ||
    sessionRole === "super_admin" ||
    getCashierTerminalSession(activeStoreId)?.cashierRole === "manager";

  const retrySale = async (transaction: POSTransaction) => {
    await updateTransactionSyncStatus(transaction.localId, "queued", undefined);
    await loadTransactions();
    await sync();
  };

  const discardSale = async (transaction: POSTransaction) => {
    if (
      !window.confirm(
        t("sync.discardConfirm", {
          number: transaction.transactionNumber,
          total: formatMoney(transaction.totals.total)
        })
      )
    ) {
      return;
    }
    await deleteTransaction(transaction.localId);
    await loadTransactions();
  };

  const unsyncedSales = transactions.filter((transaction) => transaction.syncStatus !== "synced");
  const failedItems = [
    ...transactions.filter(
      (transaction) => transaction.syncStatus === "failed" || transaction.syncStatus === "dead_letter"
    ),
    ...catalogOperations.filter((operation) => operation.syncStatus === "failed")
  ].length;

  return (
    <section className="offline-shell">
      {(loading || unsyncedSales.length > 0) && <SyncBar label={t("sync.queuedSales")} />}
      <div className="offline-summary">
        <div>
          <CloudOff size={20} />
          <span>{t("sync.queuedSales")}</span>
          <strong>{transactions.filter((transaction) => transaction.syncStatus !== "synced").length}</strong>
        </div>
        <div>
          <CheckCircle2 size={20} />
          <span>{t("sync.synced")}</span>
          <strong>{transactions.filter((transaction) => transaction.syncStatus === "synced").length}</strong>
        </div>
        <div>
          <RotateCw size={20} />
          <span>{t("sync.catalogChanges")}</span>
          <strong>{catalogOperations.length}</strong>
        </div>
        <div>
          <RotateCw size={20} />
          <span>{t("sync.heldOrders")}</span>
          <strong>{openOrders.filter((order) => order.status !== "completed" && order.status !== "cancelled" && order.syncStatus !== "synced").length}</strong>
        </div>
        <div>
          <Cloud size={20} />
          <span>{t("sync.backend")}</span>
          <strong>{isSupabaseConfigured ? t("sync.ready") : t("sync.local")}</strong>
        </div>
      </div>

      <div className="sync-actions">
        <button type="button" onClick={sync} disabled={loading}>
          <RotateCw size={18} />
          {t("sync.syncNow")}
        </button>
        <button type="button" onClick={clearSynced}>
          <Trash2 size={18} />
          {t("sync.clearSynced")}
        </button>
      </div>

      {(unsyncedSales.length > 0 || catalogOperations.length > 0 || openOrders.some((order) => order.syncStatus !== "synced" && order.status !== "cancelled" && order.status !== "completed")) && (
        <div className={`offline-attention ${failedItems > 0 ? "danger" : "info"}`}>
          <CircleAlert size={19} />
          <div>
            <strong>{failedItems > 0 ? t("sync.needsAttention") : t("sync.safelyStored")}</strong>
            <span>
              {failedItems > 0 ? t("sync.needsAttentionHint") : t("sync.safelyStoredHint")}
            </span>
          </div>
        </div>
      )}

      {syncResult && (
        <p className="sync-note">
          {t("sync.result", { attempted: syncResult.attempted, synced: syncResult.synced, failed: syncResult.failed })}
          {syncResult.deferred ? t("sync.resultDeferred", { count: syncResult.deferred }) : ""}
          {t("sync.resultCatalog", { attempted: syncResult.catalogAttempted, synced: syncResult.catalogSynced, failed: syncResult.catalogFailed })}
          {syncResult.openOrdersAttempted ? t("sync.resultHeld", { synced: syncResult.openOrdersSynced ?? 0, failed: syncResult.openOrdersFailed ?? 0 }) : ""}
          {syncResult.skippedReason ? ` · ${syncResult.skippedReason}` : ""}
          {syncResult.lastError ? ` · ${syncResult.lastError}` : ""}
        </p>
      )}

      {reprintError && <p className="sync-note" role="alert">{reprintError}</p>}

      <div className="sync-list">
        {transactions.length === 0 && <p className="empty-state">{t("sync.noOfflineSales")}</p>}
        {transactions.map((transaction) => (
          <article key={transaction.localId} className="sync-row">
            <div>
              <strong>{transaction.transactionNumber}</strong>
              <span>{formatDateTime(transaction.createdAt)}</span>
              {transaction.syncError && transaction.syncStatus !== "synced" && (
                <span className="sync-error">
                  {t("sync.syncError", { message: transaction.syncError })}
                </span>
              )}
              {transaction.syncStatus === "dead_letter" && (
                <span className="sync-error">{t("sync.deadLetterHint")}</span>
              )}
              {(canRetrySale(transaction.syncStatus) || canDiscardSale(transaction.syncStatus)) && (
                <div className="sync-row-actions">
                  {canRetrySale(transaction.syncStatus) && (
                    <button type="button" onClick={() => void retrySale(transaction)} disabled={loading}>
                      <RotateCw size={15} />
                      {t("sync.retrySale")}
                    </button>
                  )}
                  {canDiscardSale(transaction.syncStatus) &&
                    (canDiscard ? (
                      <button
                        type="button"
                        className="danger"
                        onClick={() => void discardSale(transaction)}
                        disabled={loading}
                      >
                        <Trash2 size={15} />
                        {t("sync.discardSale")}
                      </button>
                    ) : (
                      <span>{t("sync.discardManagerOnly")}</span>
                    ))}
                </div>
              )}
            </div>
            <div>
              <span>{t("sync.items", { count: transaction.items.length })}</span>
              <strong>{formatMoney(transaction.totals.total)}</strong>
            </div>
            <span className={`sync-status ${transaction.syncStatus}`}>{syncStatusLabel(transaction.syncStatus, t)}</span>
            <button
              type="button"
              className="sync-reprint-button"
              onClick={() => setPendingReprint(transaction)}
              title={t("sync.reprint")}
              aria-label={`${t("sync.reprint")} ${transaction.transactionNumber}`}
            >
              <Printer size={16} />
              <span>{t("sync.reprint")}</span>
            </button>
          </article>
        ))}
      </div>

      {catalogOperations.length > 0 && (
        <div className="sync-list" aria-label={t("sync.catalogChanges")}>
          {catalogOperations.map((operation) => (
            <article key={operation.localId} className="sync-row">
              <div>
                <strong>{operation.operation.replace(/_/g, " ")}</strong>
                <span>{formatDateTime(operation.createdAt)}</span>
              </div>
              <div>
                <span>{operation.error ?? t("sync.waiting")}</span>
              </div>
              <span className={`sync-status ${operation.syncStatus}`}>{syncStatusLabel(operation.syncStatus, t)}</span>
            </article>
          ))}
        </div>
      )}

      {openOrders.some((order) => order.syncStatus !== "synced" && order.status !== "cancelled" && order.status !== "completed") && (
        <div className="sync-list" aria-label={t("sync.heldOrders")}>
          {openOrders.filter((order) => order.syncStatus !== "synced" && order.status !== "cancelled" && order.status !== "completed").map((order) => (
            <article key={order.localId} className="sync-row">
              <div>
                <strong>{order.orderNumber}</strong>
                <span>{t("sync.linesTotal", { count: order.items.length, total: formatMoney(order.total) })}</span>
              </div>
              <div><span>{order.syncError ?? t("sync.waiting")}</span></div>
              <span className={`sync-status ${order.syncStatus === "failed" ? "failed" : "queued"}`}>{syncStatusLabel(order.syncStatus, t)}</span>
            </article>
          ))}
        </div>
      )}
      {pendingReprint && (
        <ReprintConfirmModal
          receiptNumber={pendingReprint.transactionNumber}
          total={pendingReprint.totals.total}
          onCancel={() => setPendingReprint(null)}
          onConfirm={() => void reprint(pendingReprint)}
        />
      )}
    </section>
  );
}
