import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, CircleAlert, Clock3, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { cancelOpenOrder, listOpenOrderEvents, listOpenOrders, reloadSavedOpenOrder, saveOpenOrder, type OpenOrderEvent } from "../services/openOrderService";
import { getCashierTerminalSession } from "../services/terminalSession";
import { calculateCartTotals, usePOSStore } from "../stores/posStore";
import type { CartItem, OpenOrder } from "../types/pos";
import { formatDateTime, formatMoney } from "../utils/currency";

interface OpenOrdersPanelProps {
  onResume: () => void;
}

export function OpenOrdersPanel({ onResume }: OpenOrdersPanelProps) {
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const branches = usePOSStore((state) => state.branches);
  const products = usePOSStore((state) => state.products);
  const taxRate = usePOSStore((state) => state.taxRate);
  const sessionRole = usePOSStore((state) => state.sessionRole);
  const setCartFromOpenOrder = usePOSStore((state) => state.setCartFromOpenOrder);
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

  const refresh = useCallback(async () => {
    if (!storeId || !branch?.id) {
      setOrders([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const result = await listOpenOrders(storeId, branch.id, includeHistory, access);
      setOrders(result.orders.filter((order) => order.branchId === branch.id));
      setNotice(result.error ? `Showing saved orders from this device. ${result.error}` : "");
    } catch (error) {
      setNotice(error instanceof Error ? `Held orders could not load: ${error.message}` : "Held orders could not load.");
    } finally {
      setLoading(false);
    }
  }, [access, branch?.id, includeHistory, storeId]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const handleRefresh = () => void refresh();
    window.addEventListener("nexamint:offline-queue-changed", handleRefresh);
    window.addEventListener("focus", handleRefresh);
    return () => {
      window.removeEventListener("nexamint:offline-queue-changed", handleRefresh);
      window.removeEventListener("focus", handleRefresh);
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
      const unitPrice = product.price + (variant?.priceDelta ?? 0);
      if (Math.abs(unitPrice - item.unitPrice) > 0.005) priceChanges += 1;
      return [{
        ...item,
        productName: product.name,
        sku: variant?.sku ?? product.sku,
        counterId: product.counterId,
        unitPrice,
        unitCost: product.cost,
        variantLabel: variant?.label ?? item.variantLabel
      }];
    });
    return { items, priceChanges, missing };
  };

  const resume = async (order: OpenOrder) => {
    if (order.checkoutLocalId) {
      setNotice("This order has a payment waiting to sync. Check Offline and retry synchronization before taking another payment.");
      return;
    }
    if (busyOrderId) return;
    setBusyOrderId(order.localId);
    setNotice("");
    try {
      const refreshed = currentItems(order);
      if (refreshed.missing.length) {
        setNotice(`Unavailable products need owner review: ${refreshed.missing.join(", ")}.`);
        return;
      }
      const totals = calculateCartTotals(refreshed.items, order.discount, taxRate);
      const orderChanged = refreshed.priceChanges > 0 || Math.abs(order.tax - totals.tax) > 0.01;
      if (orderChanged && !window.confirm(
        `${refreshed.priceChanges ? `${refreshed.priceChanges} item price(s) changed. ` : ""}The current total is ${formatMoney(totals.total)}. Update this held order and continue?`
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
          setNotice(`Order was kept on this device but could not be updated remotely: ${saved.error}`);
          return;
        }
        currentOrder = saved.order;
      }
      setCartFromOpenOrder(currentOrder, refreshed.items);
      onResume();
    } catch (error) {
      setNotice(error instanceof Error ? `Order could not be opened: ${error.message}` : "Order could not be opened.");
    } finally {
      setBusyOrderId("");
    }
  };

  const canCancel = !includeHistory && (sessionRole === "shop_owner" || terminalSession?.cashierRole === "manager");
  const canViewHistory = sessionRole === "shop_owner" || terminalSession?.cashierRole === "manager";
  const reloadSavedVersion = async (order: OpenOrder) => {
    if (busyOrderId || !window.confirm(
      `Discard unsynced changes on this device and reload the last saved version of ${order.orderNumber}?`
    )) return;
    setBusyOrderId(order.localId);
    setNotice("");
    try {
      const result = await reloadSavedOpenOrder(order, access);
      if (result.error || !result.order) {
        setNotice(`Saved version was not reloaded: ${result.error ?? "The saved order is unavailable."}`);
        return;
      }
      const savedOrder = result.order;
      setOrders((current) => savedOrder.status === "completed" || savedOrder.status === "cancelled"
        ? current.filter((item) => item.localId !== order.localId)
        : current.map((item) => item.localId === order.localId ? savedOrder : item));
      setNotice("Saved version reloaded. Unsynced changes from this device were discarded.");
    } catch (error) {
      setNotice(error instanceof Error ? `Saved version was not reloaded: ${error.message}` : "Saved version was not reloaded.");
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
      setNotice(error instanceof Error ? error.message : "Order history could not be loaded.");
    } finally {
      setBusyOrderId("");
    }
  };
  const cancel = async (order: OpenOrder) => {
    if (!canCancel || busyOrderId) return;
    const reason = window.prompt(`Reason for cancelling ${order.orderNumber}:`)?.trim();
    if (!reason) return;
    setBusyOrderId(order.localId);
    setNotice("");
    try {
      const result = await cancelOpenOrder(order, reason, access);
      if (result.error) {
        setNotice(`Order was not cancelled: ${result.error}`);
        return;
      }
      setOrders((current) => current.filter((item) => item.localId !== order.localId));
    } catch (error) {
      setNotice(error instanceof Error ? `Order was not cancelled: ${error.message}` : "Order was not cancelled.");
    } finally {
      setBusyOrderId("");
    }
  };

  return (
    <section className="open-orders-shell">
      <header className="open-orders-header">
        <div>
          <p className="section-eyebrow">{branch?.name ?? "Assigned branch"}</p>
          <h2>Held orders</h2>
          <span>{orders.length} {includeHistory ? "historical" : "active"} {orders.length === 1 ? "order" : "orders"}</span>
        </div>
        <div className="open-orders-controls">
          <div className="order-view-toggle" role="group" aria-label="Order view">
            <button type="button" className={!includeHistory ? "active" : ""} aria-pressed={!includeHistory} onClick={() => setIncludeHistory(false)}>Open</button>
            <button type="button" className={includeHistory ? "active" : ""} aria-pressed={includeHistory} onClick={() => setIncludeHistory(true)}>History</button>
          </div>
          <button type="button" className="secondary-action" onClick={() => void refresh()} disabled={loading} title="Refresh orders">
            <RefreshCw size={17} /> Refresh
          </button>
        </div>
      </header>

      {notice && <p className="open-orders-notice" role="status"><CircleAlert size={17} />{notice}</p>}
      {loading ? <p className="empty-state">Loading orders…</p> : orders.length === 0 ? (
        <div className="open-orders-empty">
          <Clock3 size={22} />
          <strong>No held orders</strong>
          <span>Orders saved from the register will appear here for this branch.</span>
        </div>
      ) : (
        <div className="open-orders-list">
          {orders.map((order) => (
            <article className={`open-order-row ${includeHistory ? "history" : ""}`} key={order.localId}>
              <div className="open-order-main">
                <div className="open-order-title">
                  <strong>{order.orderNumber}</strong>
                  <span className={`order-sync-state ${order.syncStatus}`}>
                    {order.checkoutLocalId
                      ? order.syncStatus === "failed" ? "Payment sync needed" : "Payment pending"
                      : order.syncStatus === "synced" ? "Synced" : order.syncStatus === "failed" ? "Sync needed" : "On this device"}
                  </span>
                </div>
                <span>{[order.customerName, order.tableReference, order.customerReference].filter(Boolean).join(" · ") || `${order.items.length} line items`}</span>
                <small>{formatDateTime(order.updatedAt)} · {order.checkoutLocalId ? "payment pending" : order.status.replace(/_/g, " ")}</small>
                {order.cancelledAt && <small>Cancelled {formatDateTime(order.cancelledAt)}{order.cancelledByName ? ` by ${order.cancelledByName}` : ""}</small>}
                {order.cancellationReason && <small>Reason: {order.cancellationReason}</small>}
                {order.syncError && <small className="open-order-error">{order.syncError}</small>}
              </div>
              <div className="open-order-total">
                <strong>{formatMoney(order.total)}</strong>
                <span>
                  {new Set(order.items.map((item) => item.roundNumber ?? 1)).size} rounds · {order.items.reduce((sum, item) => sum + item.quantity, 0)} items
                </span>
              </div>
              <div className="open-order-actions">
                {!includeHistory && <button type="button" onClick={() => void resume(order)} disabled={Boolean(busyOrderId) || Boolean(order.checkoutLocalId)}>
                  <RotateCcw size={16} /> {order.checkoutLocalId ? "Payment pending" : busyOrderId === order.localId ? "Opening…" : "Resume"}
                </button>}
                {!includeHistory && !order.checkoutLocalId && order.syncStatus === "failed" && order.serverId && (
                  <button type="button" onClick={() => void reloadSavedVersion(order)} disabled={Boolean(busyOrderId)} title="Discard local changes and reload saved order" aria-label={`Reload saved version of ${order.orderNumber}`}>
                    <RefreshCw size={16} />
                  </button>
                )}
                {canCancel && !order.checkoutLocalId && <button className="order-cancel" type="button" onClick={() => void cancel(order)} disabled={Boolean(busyOrderId)} title="Cancel held order"><Trash2 size={16} /></button>}
                {canViewHistory && (order.serverId || (order.id !== order.localId && order.syncStatus === "synced")) && (
                  <button type="button" onClick={() => void toggleOrderHistory(order)} disabled={Boolean(busyOrderId)} title="View order activity" aria-expanded={expandedOrderId === order.localId}>
                    <Clock3 size={16} />
                  </button>
                )}
                {includeHistory && <span className="order-history-status">{order.status === "completed" ? "Completed" : "Cancelled"}</span>}
                {!includeHistory && !canCancel && <ArrowRight size={17} aria-hidden="true" />}
              </div>
              {expandedOrderId === order.localId && (
                <div className="order-event-list">
                  {busyOrderId === order.localId ? <span>Loading order activity…</span> : (orderEvents[order.localId] ?? []).length === 0 ? <span>No synced activity is available.</span> : (orderEvents[order.localId] ?? []).map((event) => {
                    const after = event.eventData.after && typeof event.eventData.after === "object"
                      ? event.eventData.after as Record<string, unknown>
                      : event.eventData;
                    const total = typeof after.total === "number" ? formatMoney(after.total) : "";
                    const lineCount = Array.isArray(after.items) ? after.items.length : undefined;
                    return (
                      <div className="order-event-row" key={event.id}>
                        <strong>{event.eventType}</strong>
                        <span>{event.actorName} · {formatDateTime(event.createdAt)} · v{event.version}</span>
                        <small>{[total, lineCount === undefined ? "" : `${lineCount} lines`].filter(Boolean).join(" · ")}</small>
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
