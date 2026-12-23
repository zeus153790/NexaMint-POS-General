import type { CartItem, OpenOrder, OpenOrderStatus } from "../types/pos";
import { deleteQueuedOpenOrder, getQueuedOpenOrders, getQueuedTransactions, queueOpenOrder } from "./offlineQueue";
import { isSupabaseUuid } from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";
import { getCashierTerminalSession } from "./terminalSession";

interface OpenOrderRow {
  id: string;
  local_id: string;
  store_id: string;
  branch_id: string;
  branch_name?: string | null;
  order_number: string;
  customer_name: string | null;
  table_reference: string | null;
  customer_reference: string | null;
  assigned_to_member_id: string | null;
  status: OpenOrderStatus;
  checkout_local_id?: string | null;
  version: number;
  items: unknown;
  subtotal: number | string;
  discount: number | string;
  tax: number | string;
  total: number | string;
  notes: string | null;
  created_at: string;
  updated_at: string;
  cancelled_at: string | null;
  cancelled_by_name: string | null;
  cancellation_reason: string | null;
  customer_id?: string | null;
  price_tier?: string | null;
  claimed_by_name?: string | null;
  claim_expires_at?: string | null;
}

interface AccessContext {
  ownerAccess?: boolean;
  terminalToken?: string;
}

export interface OpenOrderEvent {
  id: string;
  eventType: "created" | "updated" | "cancelled" | "completed";
  version: number;
  actorName: string;
  eventData: Record<string, unknown>;
  createdAt: string;
}

function numberValue(value: unknown, fallback = 0) {
  if (value === null || value === undefined) return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function mapCartItems(value: unknown): CartItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    if (!candidate || typeof candidate !== "object") return [];
    const item = candidate as Record<string, unknown>;
    if (typeof item.productId !== "string" || typeof item.productName !== "string") return [];
    const quantity = numberValue(item.quantity);
    const unitPrice = numberValue(item.unitPrice);
    if (quantity <= 0 || unitPrice < 0) return [];
    return [{
      lineId: typeof item.lineId === "string" ? item.lineId : crypto.randomUUID(),
      productId: item.productId,
      variantId: typeof item.variantId === "string" ? item.variantId : undefined,
      productName: item.productName,
      sku: typeof item.sku === "string" ? item.sku : "",
      counterId: typeof item.counterId === "string" ? item.counterId : "all",
      unitPrice,
      unitCost: item.unitCost === undefined ? undefined : numberValue(item.unitCost),
      quantity,
      variantLabel: typeof item.variantLabel === "string" ? item.variantLabel : undefined,
      unitType: item.unitType === "pack" ? "pack" as const : item.unitType === "base" ? "base" as const : undefined,
      packSize: item.packSize === undefined || item.packSize === null ? undefined : numberValue(item.packSize),
      packLabel: typeof item.packLabel === "string" ? item.packLabel : undefined,
      batchNumber: typeof item.batchNumber === "string" ? item.batchNumber : undefined,
      serialNumber: typeof item.serialNumber === "string" ? item.serialNumber : undefined,
      warrantyMonths: item.warrantyMonths === undefined ? undefined : numberValue(item.warrantyMonths),
      roundNumber: Math.max(1, Math.floor(numberValue(item.roundNumber, 1)))
    }];
  });
}

function mapOrder(row: OpenOrderRow): OpenOrder {
  const order: OpenOrder = {
    id: row.id,
    localId: row.local_id,
    serverId: row.id,
    storeId: row.store_id,
    branchId: row.branch_id,
    branchName: row.branch_name ?? undefined,
    orderNumber: row.order_number,
    customerName: row.customer_name ?? undefined,
    tableReference: row.table_reference ?? undefined,
    customerReference: row.customer_reference ?? undefined,
    assignedToMemberId: row.assigned_to_member_id ?? undefined,
    customerId: row.customer_id ?? undefined,
    priceTier: row.price_tier === "wholesale" ? "wholesale" : "retail",
    claimedByName: row.claimed_by_name ?? undefined,
    claimExpiresAt: row.claim_expires_at ?? undefined,
    status: row.status,
    checkoutLocalId: row.checkout_local_id ?? undefined,
    version: row.version,
    items: mapCartItems(row.items),
    subtotal: numberValue(row.subtotal),
    discount: numberValue(row.discount),
    tax: numberValue(row.tax),
    total: numberValue(row.total),
    notes: row.notes ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    syncStatus: "synced",
    cancelledAt: row.cancelled_at ?? undefined,
    cancelledByName: row.cancelled_by_name ?? undefined,
    cancellationReason: row.cancellation_reason ?? undefined
  };
  return order;
}

function canUseRemote(storeId: string, access: AccessContext) {
  return Boolean(
    isSupabaseConfigured && supabase && isSupabaseUuid(storeId) && typeof navigator !== "undefined" && navigator.onLine &&
    (access.ownerAccess || access.terminalToken)
  );
}

function rpcRows(value: unknown): OpenOrderRow[] {
  return (Array.isArray(value) ? value : value ? [value] : []) as OpenOrderRow[];
}

export function matchesOrderView(order: OpenOrder, includeHistory: boolean) {
  return includeHistory
    ? order.status === "cancelled" || order.status === "completed"
    : order.status !== "cancelled" && order.status !== "completed";
}

export function pendingCheckoutOrder(
  order: OpenOrder,
  transactionStatus: "queued" | "syncing" | "synced" | "failed" | "dead_letter" | undefined
): OpenOrder | undefined {
  if (!order.checkoutLocalId || transactionStatus === "synced") return undefined;
  return {
    ...order,
    status: "open",
    syncStatus: transactionStatus === "failed" || transactionStatus === "dead_letter" ? "failed" : "local",
    syncError: transactionStatus === "failed" || transactionStatus === "dead_letter"
      ? "Payment sync needs attention. Check Offline and retry synchronization."
      : "Payment is saved on this device and awaiting server confirmation."
  };
}

export function shouldSyncOpenOrderBeforeCheckout(order: OpenOrder) {
  return !(order.status === "completed" && Boolean(order.checkoutLocalId) && Boolean(serverOrderId(order)));
}

export async function listOpenOrderEvents(order: OpenOrder, access: AccessContext = {}) {
  const targetOrderId = serverOrderId(order);
  if (!targetOrderId) return { events: [] as OpenOrderEvent[], error: "Order history will be available after this order syncs." };
  if (!canUseRemote(order.storeId, access)) {
    return { events: [] as OpenOrderEvent[], error: "Connect this terminal to view order history." };
  }
  const { data, error } = await supabase!.rpc("list_open_order_events", {
    target_store_id: order.storeId,
    target_order_id: targetOrderId,
    terminal_token: access.terminalToken ?? null
  });
  if (error) return { events: [] as OpenOrderEvent[], error: error.message };
  const events = (Array.isArray(data) ? data : data ? [data] : []).flatMap((candidate) => {
    if (!candidate || typeof candidate !== "object") return [];
    const row = candidate as Record<string, unknown>;
    const eventData = row.event_data && typeof row.event_data === "object" && !Array.isArray(row.event_data)
      ? row.event_data as Record<string, unknown>
      : {};
    if (typeof row.id !== "string" || typeof row.event_type !== "string" || typeof row.created_at !== "string") return [];
    if (!["created", "updated", "cancelled", "completed"].includes(row.event_type)) return [];
    return [{
      id: row.id,
      eventType: row.event_type as OpenOrderEvent["eventType"],
      version: numberValue(row.version),
      actorName: typeof row.actor_name === "string" ? row.actor_name : "Shop staff",
      eventData,
      createdAt: row.created_at
    }];
  });
  return { events };
}

function serverOrderId(order: OpenOrder) {
  const candidate = order.serverId ?? (order.id !== order.localId ? order.id : undefined);
  return candidate && isSupabaseUuid(candidate) ? candidate : null;
}


/**
 * Merge server held orders with this device's local copies.
 * Server is source of truth:
 * - a local SYNCED order absent from the server active list was completed
 *   or cancelled on another device -> tombstone it (returned in
 *   `tombstonedLocalIds` so the caller deletes the local copy), never keep
 *   showing it as held;
 * - a local unsynced edit only overrides the server copy when it is not
 *   older than the server version (another device may have moved first);
 * - checkout-pending orders stay visible until their sale syncs.
 */
export function mergeOpenOrders(
  remoteOrders: OpenOrder[],
  localOrders: OpenOrder[],
  branchId: string,
  includeHistory: boolean,
  transactionStatusById: Map<string, "queued" | "syncing" | "synced" | "failed" | "dead_letter">
): { orders: OpenOrder[]; tombstonedLocalIds: string[] } {
  const merged = new Map(remoteOrders.map((order) => [order.localId, order]));
  const tombstonedLocalIds: string[] = [];
  for (const order of localOrders) {
    if (order.branchId !== branchId) continue;
    if (order.checkoutLocalId) {
      const pendingOrder = pendingCheckoutOrder(order, transactionStatusById.get(order.checkoutLocalId));
      if (pendingOrder && !includeHistory) merged.set(order.localId, pendingOrder);
      else if (includeHistory && !pendingOrder && order.status === "completed") merged.set(order.localId, order);
      else merged.delete(order.localId);
      continue;
    }
    const remoteOrder = merged.get(order.localId);
    if (order.syncStatus !== "synced") {
      if (remoteOrder && remoteOrder.version > order.version) {
        // Another device saved a newer version; server wins, local stale
        // edit must not silently overwrite it on next sync either.
        tombstonedLocalIds.push(order.localId);
        continue;
      }
      if (matchesOrderView(order, includeHistory)) merged.set(order.localId, order);
      else merged.delete(order.localId);
    } else if (!remoteOrder) {
      if (!includeHistory && matchesOrderView(order, false)) {
        tombstonedLocalIds.push(order.localId);
      } else if (matchesOrderView(order, includeHistory)) {
        merged.set(order.localId, order);
      }
    }
  }
  return { orders: [...merged.values()], tombstonedLocalIds };
}

export async function listOpenOrders(storeId: string, branchId: string, includeHistory = false, access: AccessContext = {}) {
  const localOrders = await getQueuedOpenOrders(storeId);
  const queuedTransactions = await getQueuedTransactions(storeId);
  const transactionStatusById = new Map(queuedTransactions.map((transaction) => [transaction.localId, transaction.syncStatus]));
  if (!canUseRemote(storeId, access)) {
    const orders = localOrders
      .filter((order) => order.branchId === branchId)
      .map((order) => pendingCheckoutOrder(order, transactionStatusById.get(order.checkoutLocalId ?? "")) ?? order)
      .filter((order) => matchesOrderView(order, includeHistory));
    return { orders };
  }

  const { data, error } = await supabase!.rpc("list_open_orders", {
    target_store_id: storeId,
    target_branch_id: branchId && isSupabaseUuid(branchId) ? branchId : null,
    include_history: includeHistory,
    terminal_token: access.terminalToken ?? null
  });
  if (error) {
    return {
      orders: localOrders
        .filter((order) => order.branchId === branchId)
        .map((order) => pendingCheckoutOrder(order, transactionStatusById.get(order.checkoutLocalId ?? "")) ?? order)
        .filter((order) => matchesOrderView(order, includeHistory)),
      error: error.message
    };
  }

  const remoteOrders = rpcRows(data).map(mapOrder);
  const localById = new Map(localOrders.map((order) => [order.localId, order]));
  for (const order of remoteOrders) {
    const localOrder = localById.get(order.localId);
    if (localOrder?.syncStatus !== "synced" || localOrder.checkoutLocalId) continue;
    await queueOpenOrder(order, false);
  }
  const { orders, tombstonedLocalIds } = mergeOpenOrders(
    remoteOrders, localOrders, branchId, includeHistory, transactionStatusById
  );
  for (const localId of tombstonedLocalIds) {
    await deleteQueuedOpenOrder(localId).catch(() => undefined);
  }
  return { orders };
}

/**
 * Held-order badge count without downloading every held order's items
 * every poll (S4). Uses count_open_orders when the migration is applied;
 * before that (RPC missing) falls back to the full list length so the
 * badge keeps working pre-migration. Local unsynced held orders are
 * added on top of the server count.
 */
export async function countHeldOrders(storeId: string, branchId: string, access: AccessContext = {}) {
  const localOrders = await getQueuedOpenOrders(storeId);
  const localUnsynced = localOrders.filter(
    (order) =>
      order.branchId === branchId &&
      order.syncStatus !== "synced" &&
      !order.checkoutLocalId &&
      matchesOrderView(order, false)
  ).length;
  if (!canUseRemote(storeId, access)) {
    const localActive = localOrders.filter(
      (order) => order.branchId === branchId && matchesOrderView(order, false)
    ).length;
    return { count: localActive };
  }
  const { data, error } = await supabase!.rpc("count_open_orders", {
    target_store_id: storeId,
    target_branch_id: branchId && isSupabaseUuid(branchId) ? branchId : null,
    terminal_token: access.terminalToken ?? null
  });
  if (!error && typeof data === "number") {
    return { count: data + localUnsynced };
  }
  // Pre-migration (function missing) or unexpected shape: full-list fallback.
  const fallback = await listOpenOrders(storeId, branchId, false, access);
  if (fallback.error && !fallback.orders.length) return { error: fallback.error };
  return { count: fallback.orders.length };
}

export async function reloadSavedOpenOrder(order: OpenOrder, access: AccessContext = {}): Promise<{ order?: OpenOrder; error?: string }> {
  if (!canUseRemote(order.storeId, access) || !isSupabaseUuid(order.branchId)) {
    return { error: "Connect to this shop to reload its saved order." };
  }
  const fetchOrders = (includeHistory: boolean) => supabase!.rpc("list_open_orders", {
    target_store_id: order.storeId,
    target_branch_id: order.branchId,
    include_history: includeHistory,
    terminal_token: access.terminalToken ?? null
  });
  const activeResult = await fetchOrders(false);
  if (activeResult.error) return { error: activeResult.error.message };
  let saved = rpcRows(activeResult.data).map(mapOrder).find((candidate) => candidate.localId === order.localId);
  if (!saved) {
    const historyResult = await fetchOrders(true);
    if (historyResult.error) return { error: historyResult.error.message };
    saved = rpcRows(historyResult.data).map(mapOrder).find((candidate) => candidate.localId === order.localId);
  }
  if (!saved) return { error: "The saved order was not found. Refresh the order list before continuing." };
  await queueOpenOrder(saved);
  return { order: saved };
}

/** Missing-RPC detection so new RPCs degrade pre-migration. */
export function isMissingRpcError(message: string | undefined | null, fn: string) {
  const text = message ?? "";
  return text.includes(fn) || text.includes("Could not find the function") || text.includes("PGRST202");
}

/**
 * Lease a held order to this terminal before resuming (Batch B F10), so
 * two tills cannot both check it out. Pre-migration (RPC missing) or
 * offline: proceed without a claim -- the server still records a second
 * offline checkout as a flagged duplicate instead of dead-lettering it.
 */
export async function claimOpenOrder(
  order: OpenOrder,
  access: AccessContext = {}
): Promise<{ claimed?: boolean; unavailable?: boolean; error?: string }> {
  const targetOrderId = serverOrderId(order);
  if (!targetOrderId || !canUseRemote(order.storeId, access)) {
    return { unavailable: true };
  }
  const { error } = await supabase!.rpc("claim_open_order", {
    target_store_id: order.storeId,
    target_order_id: targetOrderId,
    terminal_token: access.terminalToken ?? null
  });
  if (error) {
    return isMissingRpcError(error.message, "claim_open_order")
      ? { unavailable: true }
      : { error: error.message };
  }
  return { claimed: true };
}

export async function saveOpenOrder(
  order: OpenOrder,
  access: AccessContext = {},
  options: { releaseClaim?: boolean } = {}
) {
  const localOrder = { ...order, syncStatus: "local" as const, syncError: undefined, updatedAt: new Date().toISOString() };
  await queueOpenOrder(localOrder);
  if (!canUseRemote(order.storeId, access)) {
    return { order: localOrder };
  }

  const targetOrderId = serverOrderId(order);
  const { data, error } = await supabase!.rpc("save_open_order", {
    target_store_id: order.storeId,
    target_order_id: targetOrderId,
    expected_version: targetOrderId ? order.version : null,
    order_payload: {
      localId: order.localId,
      branchId: order.branchId,
      customerName: order.customerName ?? null,
      tableReference: order.tableReference ?? null,
      customerReference: order.customerReference ?? null,
      assignedToMemberId: order.assignedToMemberId ?? null,
      customerId: order.customerId ?? null,
      priceTier: order.priceTier ?? "retail",
      releaseClaim: options.releaseClaim ?? false,
      status: order.status,
      notes: order.notes ?? null,
      items: order.items,
      subtotal: order.subtotal,
      discount: order.discount,
      tax: order.tax,
      total: order.total
    },
    terminal_token: access.terminalToken ?? null
  });
  if (error) {
    const failedOrder = { ...localOrder, syncStatus: "failed" as const, syncError: error.message };
    await queueOpenOrder(failedOrder);
    return { order: failedOrder, error: error.message };
  }

  const saved = rpcRows(data)[0] as { id?: string; order_number?: string; version?: number; status?: OpenOrderStatus } | undefined;
  if (!saved?.id) {
    const message = "Supabase did not return a saved order.";
    const failedOrder = { ...localOrder, syncStatus: "failed" as const, syncError: message };
    await queueOpenOrder(failedOrder);
    return { order: failedOrder, error: message };
  }

  const syncedOrder: OpenOrder = {
    ...localOrder,
    id: saved.id,
    serverId: saved.id,
    orderNumber: saved.order_number ?? localOrder.orderNumber,
    version: Number(saved.version ?? localOrder.version),
    status: saved.status ?? localOrder.status,
    syncStatus: "synced",
    syncError: undefined
  };
  await queueOpenOrder(syncedOrder);
  return { order: syncedOrder };
}

export async function markOpenOrderCheckoutPending(order: OpenOrder, checkoutLocalId: string) {
  const completedOrder: OpenOrder = {
    ...order,
    status: "completed",
    checkoutLocalId,
    syncError: undefined,
    updatedAt: new Date().toISOString()
  };
  await queueOpenOrder(completedOrder);
  return completedOrder;
}

export async function cancelOpenOrder(order: OpenOrder, reason: string, access: AccessContext = {}) {
  const targetOrderId = serverOrderId(order);
  if (!targetOrderId && order.syncStatus === "local") {
    const cancelled = { ...order, status: "cancelled" as const, syncStatus: "local" as const, cancelledAt: new Date().toISOString(), cancellationReason: reason, updatedAt: new Date().toISOString() };
    await queueOpenOrder(cancelled);
    return { order: cancelled };
  }
  if (!canUseRemote(order.storeId, access)) {
    const cancelled = {
      ...order,
      status: "cancelled" as const,
      syncStatus: "failed" as const,
      syncError: `cancel_pending:${reason}`,
      cancelledAt: new Date().toISOString(),
      cancellationReason: reason,
      updatedAt: new Date().toISOString()
    };
    await queueOpenOrder(cancelled);
    return { order: cancelled };
  }
  const { error } = await supabase!.rpc("cancel_open_order", {
    target_store_id: order.storeId,
    target_order_id: targetOrderId,
    expected_version: order.version,
    reason_value: reason,
    terminal_token: access.terminalToken ?? null,
    target_local_id: order.localId
  });
  if (error) return { error: error.message };
  const cancelled = { ...order, status: "cancelled" as const, version: order.version + 1, syncStatus: "synced" as const, syncError: undefined, cancelledAt: new Date().toISOString(), cancellationReason: reason, updatedAt: new Date().toISOString() };
  await queueOpenOrder(cancelled);
  return { order: cancelled };
}

export async function syncQueuedOpenOrders(storeId?: string) {
  let queued: OpenOrder[];
  try {
    queued = (await getQueuedOpenOrders(storeId)).filter((order) =>
      order.syncStatus !== "synced" && (order.status !== "completed" || Boolean(order.checkoutLocalId))
    );
  } catch (error) {
    return {
      attempted: 0,
      synced: 0,
      failed: 0,
      lastError: error instanceof Error ? `Held-order queue is unavailable: ${error.message}` : "Held-order queue is unavailable."
    };
  }
  const terminalSession = getCashierTerminalSession(storeId);
  let ownerAccess = false;
  if (!terminalSession?.token && supabase) {
    try {
      const { data } = await supabase.auth.getSession();
      ownerAccess = Boolean(data.session);
    } catch {
      ownerAccess = false;
    }
  }
  const access: AccessContext = terminalSession?.token
    ? { terminalToken: terminalSession.token }
    : { ownerAccess };
  let synced = 0;
  let failed = 0;
  let lastError: string | undefined;
  for (const order of queued) {
    const checkoutPending = order.status === "completed" && Boolean(order.checkoutLocalId);
    if (order.status === "completed" && !checkoutPending) continue;
    // A server-backed checkout owns the state transition to completed inside
    // record_offline_transaction. Never reopen that order during a retry.
    if (checkoutPending && !shouldSyncOpenOrderBeforeCheckout(order)) continue;
    if (order.status === "cancelled") {
      const reason = order.syncError?.startsWith("cancel_pending:") ? order.syncError.slice("cancel_pending:".length) : "Cancelled on this device";
      const targetOrderId = serverOrderId(order);
      if ((!targetOrderId && order.syncStatus === "local") || !canUseRemote(order.storeId, access)) continue;
      try {
        const { error } = await supabase!.rpc("cancel_open_order", {
          target_store_id: order.storeId,
          target_order_id: targetOrderId,
          expected_version: order.version,
          reason_value: reason,
          terminal_token: access.terminalToken ?? null,
          target_local_id: order.localId
        });
        if (error) throw new Error(error.message);
        synced += 1;
        await queueOpenOrder({ ...order, serverId: targetOrderId ?? order.serverId, syncStatus: "synced", syncError: undefined, version: order.version + 1, cancelledAt: order.cancelledAt ?? new Date().toISOString(), cancellationReason: reason });
      } catch (error) {
        failed += 1;
        lastError = error instanceof Error ? error.message : "Held-order cancellation could not be synced.";
      }
      continue;
    }
    if (terminalSession?.branchId && order.branchId !== terminalSession.branchId) {
      failed += 1;
      lastError = "A held order belongs to a different registered terminal branch.";
      continue;
    }
    try {
      const result = await saveOpenOrder(checkoutPending ? { ...order, status: "open" } : order, access);
      if (result.error || result.order.syncStatus !== "synced") {
        failed += 1;
        lastError = result.error ?? "Open order is waiting for an authenticated owner or registered terminal.";
        if (checkoutPending) {
          await queueOpenOrder({
            ...result.order,
            status: "completed",
            checkoutLocalId: order.checkoutLocalId
          });
        }
      } else {
        synced += 1;
        if (checkoutPending) {
          await queueOpenOrder({
            ...result.order,
            status: "completed",
            checkoutLocalId: order.checkoutLocalId,
            syncStatus: "synced",
            syncError: undefined
          });
        }
      }
    } catch (error) {
      failed += 1;
      lastError = error instanceof Error ? error.message : "Held order could not be synced.";
    }
  }
  return { attempted: queued.length, synced, failed, lastError };
}
