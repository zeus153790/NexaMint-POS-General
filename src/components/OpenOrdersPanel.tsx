import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, CircleAlert, Clock3, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { cancelOpenOrder, claimOpenOrder, listOpenOrderEvents, listOpenOrders, reloadSavedOpenOrder, saveOpenOrder, type OpenOrderEvent } from "../services/openOrderService";
import { resolveUnitPrice } from "../utils/pricing";
import { getCashierTerminalSession } from "../services/terminalSession";
import { calculateCartTotals, usePOSStore } from "../stores/posStore";
import type { CartItem, OpenOrder } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";
import { useT } from "../i18n/language";
import { formatSyncedTime, useLiveRefresh } from "../hooks/useLiveRefresh";
import { POS_REALTIME_EVENT, pollingIntervalMs, useRealtimeMode } from "../services/terminalRealtime";

interface OpenOrdersPanelProps {
  onResume: () => void;
}

export function OpenOrdersPanel({ onResume }: OpenOrdersPanelProps) {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const branches = usePOSStore((state) => state.branches);
  const products = usePOSStore((state) => state.products);
  const taxRate = usePOSStore((state) => state.taxRate);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const setCartFromOpenOrder = usePOSStore((state) => state.setCartFromOpenOrder);
  const cart = usePOSStore((state) => state.cart);
  const activeOrderId = usePOSStore((state) => state.activeOrderId);
  const discount = usePOSStore((state) => state.discount);
  const storeId = useMemo(
    () => clients.find((client) => client.id === activeClientId)?.storeId ?? activeClientId,
    [activeClientId, clients]
  );
  const branch = branches.find((item) => item.id === activeBranchId && item.isActive);
  const terminalSession = getCashierTerminalSession(storeId);
  const access = useMemo(() => sessionRole === "shop_owner"
    ? { ownerAccess: true as const }
    : { terminalToken: terminalSession?.token }, [sessionRole, terminalSession?.token]);
  const [orders, setOrders] = useState<OpenOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyOrderId, setBusyOrderId] = useState("");
  const [notice, setNotice] = useState("");
  const [includeHistory, setIncludeHistory] = useState(false);
  const [expandedOrderId, setExpandedOrderId] = useState("");
  const [orderEvents, setOrderEvents] = useState<Record<string, OpenOrderEvent[]>>({});

  const refresh = useCallback(async (silent = false) => {
    if (!storeId || !branch?.id) {
      setOrders([]);
      setLoading(false);
      return;
    }
    // Only the very first load shows the loading placeholder. Silent
    // realtime/poll refreshes and manual refreshes keep the current list
    // on screen instead of blanking it.
    if (!silent && orders.length === 0) setLoading(true);
    try {
      const result = await listOpenOrders(storeId, branch.id, includeHistory, access);
      setOrders(result.orders.filter((order) => order.branchId === branch.id));
      setNotice(result.error ? t("orders.showingDeviceOrders", { message: result.error }) : "");
    } catch (error) {
      setNotice(error instanceof Error ? t("orders.loadFailedDetail", { message: error.message }) : t("orders.loadFailed"));
    } finally {
      // Always clear loading, including silent refreshes: the initial load
      // runs through useLiveRefresh as refresh(true), so gating this on
      // !silent left the panel stuck on "Loading orders..." forever while
      // the fetched orders sat hidden behind it (and the Refresh button
      // stayed disabled, so there was no way out).
      setLoading(false);
    }
  }, [access, branch?.id, includeHistory, orders.length, storeId, t]);

  // Cross-device: another till holding/updating/cancelling an order must
  // appear here within seconds, without manual refresh. Realtime Broadcast
  // triggers an immediate refresh when live (poll relaxes to 30s safety
  // net); otherwise poll every 5s while visible.
  const realtimeMode = useRealtimeMode();
  const { lastSyncedAt, syncing } = useLiveRefresh(
    useCallback(() => refresh(true), [refresh]),
    { intervalMs: pollingIntervalMs(5000, 30000, realtimeMode), trackStatus: true }
  );
  useEffect(() => {
    const handleRefresh = () => void refresh(true);
    const handleRealtime = (event: Event) => {
      if ((event as CustomEvent<{ scope?: string }>).detail?.scope === "open_orders") {
        void refresh(true);
      }
    };
    window.addEventListener("nexamint:offline-queue-changed", handleRefresh);
    window.addEventListener(POS_REALTIME_EVENT, handleRealtime);
    return () => {
      window.removeEventListener("nexamint:offline-queue-changed", handleRefresh);
      window.removeEventListener(POS_REALTIME_EVENT, handleRealtime);
    };
  }, [refresh]);

  const currentItems = (order: OpenOrder): { items: CartItem[]; priceChanges: number; missing: string[] } => {
    let priceChanges = 0;
    const missing: string[] = [];
    const items = order.items.flatMap((item) => {
      if (item.productId === "manual") return [item];
      const product = products.find((candidate) => candidate.id === item.productId);
      const variant = item.variantId ? product?.variants?.find((candidate) => candidate.id === item.variantId) : undefined;
      if (!product || (item.variantId && !variant)) {
        missing.push(item.productName);
        return [];
      }
      // Same pricing rules as Sell (Batch B F5): pack lines keep the
      // pack price, wholesale/variant-absolute resolve from the catalog
      // at the order's tier. Customer-override orders keep their held
      // price here -- the override is re-applied when the customer is
      // selected at payment, and the server validates it on re-save.
      const unitPrice = item.unitType === "pack"
        ? product.packPrice ?? item.unitPrice
        : order.customerId
          ? item.unitPrice
          : resolveUnitPrice({ product, variant, tier: order.priceTier ?? "retail" });
      if (Math.abs(unitPrice - item.unitPrice) > 0.005) priceChanges += 1;
      return [{
        ...item,
        productName: product.name,
        sku: item.unitType === "pack" ? product.packBarcode ?? product.sku : variant?.sku ?? product.sku,
        counterId: product.counterId,
        unitPrice,
        unitCost: item.unitType === "pack" ? product.cost * (item.packSize ?? product.packSize ?? 1) : product.cost,
        packSize: item.unitType === "pack" ? product.packSize ?? item.packSize : item.packSize,
        variantLabel: variant?.label ?? item.variantLabel
      }];
    });
    return { items, priceChanges, missing };
  };

  const resume = async (initialOrder: OpenOrder) => {
    // Resume guard: never silently replace a non-empty cart. Resuming the
    // order already in the cart is fine; anything else needs a confirm.
    const isCurrentOrder =
      activeOrderId === initialOrder.id || activeOrderId === initialOrder.localId;
    if (cart.length > 0 && !isCurrentOrder) {
      const cartTotals = calculateCartTotals(cart, discount, taxRate);
      const confirmed = window.confirm(
        t("orders.resumeReplaceConfirm", {
          count: cart.reduce((sum, item) => sum + item.quantity, 0),
          total: formatMoney(cartTotals.total),
          order: initialOrder.customerName
            ? `${initialOrder.orderNumber} (${initialOrder.customerName})`
            : initialOrder.orderNumber
        })
      );
      if (!confirmed) return;
    }
    let order = initialOrder;
    if (order.checkoutLocalId) {
      setNotice(t("orders.paymentWaitingSync"));
      return;
    }
    if (busyOrderId) return;
    setBusyOrderId(order.localId);
    setNotice("");
    try {
      // Another device may have updated/completed/cancelled this order
      // since the list loaded. Reload the server version before resuming
      // so two tills never check out the same held order twice.
      if (order.serverId && order.syncStatus === "synced") {
        const reloaded = await reloadSavedOpenOrder(order, access);
        if (reloaded.order && (reloaded.order.status === "completed" || reloaded.order.status === "cancelled")) {
          setNotice(t("orders.alreadyFinished"));
          await refresh(true);
          return;
        }
        if (reloaded.order && reloaded.order.version !== order.version) {
          order = reloaded.order;
        }
      }
      // Lease the order to this terminal before resuming (Batch B F10):
      // another till resuming it gets a clear in-use message instead of
      // both tills taking payment. Pre-migration/offline this is a
      // no-op and the server flags any duplicate checkout at sync.
      if (order.serverId && order.syncStatus === "synced") {
        const claim = await claimOpenOrder(order, access);
        if (claim.error) {
          setNotice(claim.error);
          await refresh(true);
          return;
        }
      }
      const refreshed = currentItems(order);
      if (refreshed.missing.length) {
        setNotice(t("orders.unavailableProducts", { names: refreshed.missing.join(", ") }));
        return;
      }
      const totals = calculateCartTotals(refreshed.items, order.discount, taxRate);
      const orderChanged = refreshed.priceChanges > 0 || Math.abs(order.tax - totals.tax) > 0.01;
      if (orderChanged && !window.confirm(
        refreshed.priceChanges
          ? t("orders.pricesChangedConfirm", { count: refreshed.priceChanges, total: formatMoney(totals.total) })
          : t("orders.totalConfirm", { total: formatMoney(totals.total) })
      )) return;

      let currentOrder = order;
      if (orderChanged) {
        const saved = await saveOpenOrder({
          ...order,
          items: refreshed.items,
          subtotal: totals.subtotal,
          discount: totals.discount,
          tax: totals.tax,
          total: totals.total,
          branchId: branch?.id ?? order.branchId
        }, access);
        if (saved.error) {
          setNotice(t("orders.keptLocalUpdateFailed", { message: saved.error }));
          return;
        }
        currentOrder = saved.order;
      }
      setCartFromOpenOrder(currentOrder, refreshed.items);
      onResume();
    } catch (error) {
      setNotice(error instanceof Error ? t("orders.openFailedDetail", { message: error.message }) : t("orders.openFailed"));
    } finally {
      setBusyOrderId("");
    }
  };

  const renameLabel = async (order: OpenOrder) => {
    if (busyOrderId || order.checkoutLocalId) return;
    const input = window.prompt(t("orders.labelPrompt"), order.customerName ?? "");
    if (input === null) return;
    const customerName = input.trim().slice(0, 120) || undefined;
    setBusyOrderId(order.localId);
    setNotice("");
    try {
      const saved = await saveOpenOrder({ ...order, customerName }, access);
      if (saved.error) {
        setNotice(t("orders.labelSaveFailed", { message: saved.error }));
        return;
      }
      setOrders((current) =>
        current.map((item) => (item.localId === order.localId ? saved.order : item))
      );
      setNotice(t("orders.labelSaved"));
    } catch (error) {
      setNotice(
        t("orders.labelSaveFailed", {
          message: error instanceof Error ? error.message : t("orders.loadFailed")
        })
      );
    } finally {
      setBusyOrderId("");
    }
  };

  const canCancel = !includeHistory && (sessionRole === "shop_owner" || terminalSession?.cashierRole === "manager");
  const canViewHistory = sessionRole === "shop_owner" || terminalSession?.cashierRole === "manager";
  const reloadSavedVersion = async (order: OpenOrder) => {
    if (busyOrderId || !window.confirm(
      t("orders.discardConfirm", { order: order.orderNumber })
    )) return;
    setBusyOrderId(order.localId);
    setNotice("");
    try {
      const result = await reloadSavedOpenOrder(order, access);
      if (result.error || !result.order) {
        setNotice(t("orders.reloadFailed", { message: result.error ?? t("orders.savedUnavailable") }));
        return;
      }
      const savedOrder = result.order;
      setOrders((current) => savedOrder.status === "completed" || savedOrder.status === "cancelled"
        ? current.filter((item) => item.localId !== order.localId)
        : current.map((item) => item.localId === order.localId ? savedOrder : item));
      setNotice(t("orders.reloaded"));
    } catch (error) {
      setNotice(t("orders.reloadFailed", { message: error instanceof Error ? error.message : t("orders.savedUnavailable") }));
    } finally {
      setBusyOrderId("");
    }
  };
  const toggleOrderHistory = async (order: OpenOrder) => {
    if (expandedOrderId === order.localId) {
      setExpandedOrderId("");
      return;
    }
    setExpandedOrderId(order.localId);
    if (orderEvents[order.localId]) return;
    setBusyOrderId(order.localId);
    setNotice("");
    try {
      const result = await listOpenOrderEvents(order, access);
      if (result.error) setNotice(result.error);
      else setOrderEvents((current) => ({ ...current, [order.localId]: result.events }));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : t("orders.historyLoadFailed"));
    } finally {
      setBusyOrderId("");
    }
  };
  const cancel = async (order: OpenOrder) => {
    if (!canCancel || busyOrderId) return;
    const reason = window.prompt(t("orders.cancelReasonPrompt", { order: order.orderNumber }))?.trim();
    if (!reason) return;
    setBusyOrderId(order.localId);
    setNotice("");
    try {
      const result = await cancelOpenOrder(order, reason, access);
      if (result.error) {
        setNotice(t("orders.cancelFailedDetail", { message: result.error }));
        return;
      }
      setOrders((current) => current.filter((item) => item.localId !== order.localId));
    } catch (error) {
      setNotice(error instanceof Error ? t("orders.cancelFailedDetail", { message: error.message }) : t("orders.cancelFailed"));
    } finally {
      setBusyOrderId("");
    }
  };

  return (
    <section className="open-orders-shell">
      <header className="open-orders-header">
        <div>
          <p className="section-eyebrow">{branch?.name ?? t("app.assignedBranch")}</p>
          <h2>{t("orders.title")}</h2>
          <span>{includeHistory ? t("orders.historyCount", { count: orders.length }) : t("orders.activeCount", { count: orders.length })}</span>
        </div>
        <div className="open-orders-controls">
          <div className="order-view-toggle" role="group" aria-label={t("orders.title")}>
            <button type="button" className={!includeHistory ? "active" : ""} aria-pressed={!includeHistory} onClick={() => setIncludeHistory(false)}>{t("orders.open")}</button>
            <button type="button" className={includeHistory ? "active" : ""} aria-pressed={includeHistory} onClick={() => setIncludeHistory(true)}>{t("orders.history")}</button>
          </div>
          <span className="sync-state" role="status">
            {syncing ? t("common.syncing") : lastSyncedAt ? t("common.lastSynced", { time: formatSyncedTime(lastSyncedAt) }) : ""}
          </span>
          <button type="button" className="secondary-action" onClick={() => void refresh()} disabled={loading} title={t("orders.refreshTitle")}>
            <RefreshCw size={17} /> {t("common.refresh")}
          </button>
        </div>
      </header>

      {notice && (
        <p className="open-orders-notice" role="status">
          <CircleAlert size={17} />{notice}
          <button type="button" className="secondary-action" onClick={() => void refresh()} disabled={loading}>
            <RefreshCw size={15} /> {t("common.refresh")}
          </button>
        </p>
      )}
      {loading ? <p className="empty-state">{t("orders.loading")}</p> : orders.length === 0 ? (
        <div className="open-orders-empty">
          <Clock3 size={22} />
          <strong>{t("orders.empty")}</strong>
          <span>{t("orders.emptyHint")}</span>
          <button type="button" className="open-orders-go-sell" onClick={onResume}>
            {t("orders.goSell")}
          </button>
        </div>
      ) : (
        <div className="open-orders-list">
          {orders.map((order) => (
            <article className={`open-order-row ${includeHistory ? "history" : ""}`} key={order.localId}>
              <div className="open-order-main">
                <div className="open-order-title">
                  <strong>{order.customerName ? `${order.customerName} · ${order.orderNumber}` : order.orderNumber}</strong>
                  <span className={`order-sync-state ${order.syncStatus}`}>
                    {order.checkoutLocalId
                      ? order.syncStatus === "failed" ? t("orders.paymentSyncNeeded") : t("orders.paymentPending")
                      : order.syncStatus === "synced" ? t("orders.synced") : order.syncStatus === "failed" ? t("orders.syncNeeded") : t("orders.onThisDevice")}
                  </span>
                </div>
                <span>{[order.customerName, order.tableReference, order.customerReference].filter(Boolean).join(" · ") || t("orders.lineItems", { count: order.items.length })}</span>
                <small>{formatDateTime(order.updatedAt)} · {order.checkoutLocalId ? t("orders.statusPaymentPending") : order.status === "held" ? t("orders.statusHeld") : order.status.replace(/_/g, " ")}</small>
                {order.cancelledAt && <small>{order.cancelledByName ? t("orders.cancelledBy", { time: formatDateTime(order.cancelledAt), name: order.cancelledByName }) : t("orders.cancelledAt", { time: formatDateTime(order.cancelledAt) })}</small>}
                {order.cancellationReason && <small>{t("orders.reason", { reason: order.cancellationReason })}</small>}
                {order.claimExpiresAt && new Date(order.claimExpiresAt).getTime() > Date.now() && order.claimedByName && (
                  <small>{t("orders.inUseBy", { name: order.claimedByName })}</small>
                )}
                {order.syncError && <small className="open-order-error">{order.syncError}</small>}
              </div>
              <div className="open-order-total">
                <strong>{formatMoney(order.total)}</strong>
                <span>
                  {t("orders.roundsItems", { rounds: new Set(order.items.map((item) => item.roundNumber ?? 1)).size, items: order.items.reduce((sum, item) => sum + item.quantity, 0) })}
                </span>
              </div>
              <div className="open-order-actions">
                {!includeHistory && !order.checkoutLocalId && (
                  <button type="button" onClick={() => void renameLabel(order)} disabled={Boolean(busyOrderId)}>
                    {t("orders.renameLabel")}
                  </button>
                )}
                {!includeHistory && <button type="button" onClick={() => void resume(order)} disabled={Boolean(busyOrderId) || Boolean(order.checkoutLocalId)}>
                  <RotateCcw size={16} /> {order.checkoutLocalId ? t("orders.paymentPending") : busyOrderId === order.localId ? t("orders.opening") : t("orders.resume")}
                </button>}
                {!includeHistory && !order.checkoutLocalId && order.syncStatus === "failed" && order.serverId && (
                  <button type="button" onClick={() => void reloadSavedVersion(order)} disabled={Boolean(busyOrderId)} title={t("orders.reloadSavedTitle")} aria-label={t("orders.reloadSavedLabel", { order: order.orderNumber })}>
                    <RefreshCw size={16} />
                  </button>
                )}
                {canCancel && !order.checkoutLocalId && <button className="order-cancel" type="button" onClick={() => void cancel(order)} disabled={Boolean(busyOrderId)} title={t("orders.cancelTitle")} aria-label={t("orders.cancelTitle")}><Trash2 size={16} /></button>}
                {canViewHistory && (order.serverId || (order.id !== order.localId && order.syncStatus === "synced")) && (
                  <button type="button" onClick={() => void toggleOrderHistory(order)} disabled={Boolean(busyOrderId)} title={t("orders.viewActivity")} aria-label={t("orders.viewActivity")} aria-expanded={expandedOrderId === order.localId}>
                    <Clock3 size={16} />
                  </button>
                )}
                {includeHistory && <span className="order-history-status">{order.status === "completed" ? t("orders.completed") : t("orders.cancelled")}</span>}
                {!includeHistory && !canCancel && <ArrowRight size={17} aria-hidden="true" />}
              </div>
              {expandedOrderId === order.localId && (
                <div className="order-event-list">
                  {busyOrderId === order.localId ? <span>{t("orders.loadingActivity")}</span> : (orderEvents[order.localId] ?? []).length === 0 ? <span>{t("orders.noActivity")}</span> : (orderEvents[order.localId] ?? []).map((event) => {
                    const after = event.eventData.after && typeof event.eventData.after === "object"
                      ? event.eventData.after as Record<string, unknown>
                      : event.eventData;
                    const total = typeof after.total === "number" ? formatMoney(after.total) : "";
                    const lineCount = Array.isArray(after.items) ? after.items.length : undefined;
                    return (
                      <div className="order-event-row" key={event.id}>
                        <strong>{event.eventType}</strong>
                        <span>{event.actorName} · {formatDateTime(event.createdAt)} · v{event.version}</span>
                        <small>{[total, lineCount === undefined ? "" : t("orders.lines", { count: lineCount })].filter(Boolean).join(" · ")}</small>
                      </div>
                    );
                  })}
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
