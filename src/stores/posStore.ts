import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import { defaultPreset, shopPresets } from "../data/presets";
import { supportedModules } from "../data/capabilities";
import { IS_DEMO_MODE } from "../config/appMode";
import type {
  Branch,
  CartItem,
  CartTotals,
  ClientAccount,
  Counter,
  CreateClientInput,
  CreateProductInput,
  InventoryMovement,
  PosModule,
  OpenOrder,
  Product,
  ProductVariant,
  SalesLedgerEntry,
  SessionRole,
  ShopPreset,
  TrackingMode,
  UpdateProductInput
} from "../types/pos";
import { roundToTwoDecimals, roundToWholeKyat, yangonBusinessDate } from "../utils/currency";
import { DEFAULT_EXPIRY_ALERT_DAYS, expirySummary, fefoLots } from "../utils/expiry";
import { scannedCodeCandidates, scannedCodeMatches } from "../utils/scanner";
import { roundQuantity } from "../utils/cartMath";
import { noteFrequentAdd } from "../utils/frequentProducts";
import { hasPack, lineBaseQuantity, repriceCart, resolveUnitPrice, subscriptionAllowsOpen, type PriceTier } from "../utils/pricing";

/**
 * Cart hidden by Lock/idle. The visible cart is always empty while locked;
 * this snapshot returns only when the same identity unlocks (cashier id,
 * or the shop owner for an owner-built cart). A different cashier, an
 * explicit logout, an admin visit, or 12 hours passing clears it. The
 * discount is deliberately not snapshotted: a manager-approved discount
 * must be re-approved after a lock, never resurrected.
 */
export interface LockedCart {
  items: CartItem[];
  /** "cashier:<memberId>", "owner:<clientId>", or "" for demo/local. */
  ownerKey: string;
  savedAt: string;
  activeOrderId: string;
  activeOrderRound: number;
}

/** Single-sale manager approval (discount or manual item); never persisted. */
export interface DiscountApproval {
  token: string;
  managerName: string;
  maxDiscount: number;
  expiresAt: string;
}

interface TenantInventorySnapshot {
  products: Product[];
  inventoryMovements: InventoryMovement[];
  salesLedger: SalesLedgerEntry[];
  /** True when the last activity load hit the row cap; reports may be incomplete. */
  activityTruncated?: boolean;
}

type CatalogVisibility = "owner" | "cashier";

interface POSState {
  storeName: string;
  cashierName: string;
  isUnlocked: boolean;
  sessionRole: SessionRole;
  activeClientId: string;
  clients: ClientAccount[];
  selectedPresetId: string;
  enabledModules: PosModule[];
  counters: Counter[];
  branches: Branch[];
  activeBranchId: string;
  products: Product[];
  inventoryMovements: InventoryMovement[];
  salesLedger: SalesLedgerEntry[];
  activityTruncated: boolean;
  tenantInventory: Record<string, TenantInventorySnapshot>;
  activeCounterId: string;
  search: string;
  cart: CartItem[];
  lockedCart: LockedCart | null;
  /** Identity that owns the visible cart, for lock/persist snapshots. */
  cartOwnerKey: string;
  discountApproval: DiscountApproval | null;
  /** Manager approval covering this cart's manual-item total (Batch C). */
  manualApproval: DiscountApproval | null;
  /** Price-check mode: tap/scan shows price without adding to cart. */
  priceCheckMode: boolean;
  /** Products a manager approved selling past expiry for this cart (U3). */
  expiryOverrideProductIds: string[];
  activeOrderId: string;
  activeOrderRound: number;
  discount: number;
  /** Retail/wholesale price tier for the current cart (U4b). */
  priceTier: PriceTier;
  taxRate: number;
  forceOffline: boolean;
  /** Demo-only admin PIN, seeded at startup in demo mode. Never persisted. */
  demoAdminPin: string;
  setStoreProfile: (storeName: string, cashierName: string) => void;
  unlockWithPin: (pin: string) => boolean;
  unlockClientSession: (clientId: string, pin: string) => boolean;
  unlockVerifiedClientSession: (clientId: string, cashierId?: string) => boolean;
  unlockShopOwnerSession: (clientId: string) => boolean;
  unlockAdmin: (pin: string) => boolean;
  seedDemoData: (clients: ClientAccount[], products: Product[], adminPin: string) => void;
  unlockAdminSession: () => void;
  lockTerminal: (options?: { ownerKey?: string; clearLockedCart?: boolean }) => void;
  clearLockedCart: () => void;
  setDiscountApproval: (approval: DiscountApproval | null) => void;
  setManualApproval: (approval: DiscountApproval | null) => void;
  setPriceCheckMode: (enabled: boolean) => void;
  approveExpiredSale: (productId: string) => void;
  setPreset: (presetId: string) => void;
  setActiveClient: (clientId: string) => void;
  setBranches: (branches: Branch[], preferredBranchId?: string) => void;
  setActiveBranch: (branchId: string) => void;
  createClient: (input: CreateClientInput) => ClientAccount;
  mergeClients: (clients: ClientAccount[]) => void;
  refreshActiveClientProfile: (client: ClientAccount) => void;
  replaceClientsForSession: (clients: ClientAccount[]) => void;
  updateClientModules: (clientId: string, modules: PosModule[]) => void;
  toggleClientActive: (clientId: string) => void;
  updateClientPlan: (
    clientId: string,
    values: Pick<ClientAccount, "plan" | "monthlyPrice" | "setupFee" | "trialEndsAt" | "notes">
  ) => void;
  updateClientProvisioning: (
    clientId: string,
    values: Pick<ClientAccount, "storeId" | "authUserId" | "provisionStatus" | "provisionError">
  ) => void;
  toggleModule: (module: PosModule) => void;
  createCounter: (input: Pick<Counter, "name" | "accent">) => Counter;
  updateCounter: (counterId: string, values: Partial<Pick<Counter, "name" | "accent">>) => void;
  deleteCounter: (counterId: string) => void;
  setActiveCounter: (counterId: string) => void;
  setSearch: (search: string) => void;
  setForceOffline: (forceOffline: boolean) => void;
  createProduct: (input: CreateProductInput) => Product;
  updateProduct: (productId: string, input: UpdateProductInput) => Product | undefined;
  setProductActive: (productId: string, isActive: boolean) => Product | undefined;
  adjustStock: (productId: string, quantityChange: number, reason?: string, lotId?: string) => InventoryMovement | undefined;
  receiveStock: (
    productId: string,
    quantity: number,
    unitCost: number,
    reason?: string,
    reference?: string,
    supplierId?: string,
    supplierName?: string,
    lot?: { expiryDate?: string; batchNumber?: string }
  ) => InventoryMovement | undefined;
  countStock: (productId: string, countedQuantity: number, reason?: string) => InventoryMovement | undefined;
  setProductsForActiveTenant: (products: Product[], visibility?: CatalogVisibility) => void;
  setActivityForActiveTenant: (
    activity: Pick<TenantInventorySnapshot, "inventoryMovements" | "salesLedger"> & { truncated?: boolean }
  ) => void;
  addProductToCart: (product: Product, variant?: ProductVariant) => void;
  addPackToCart: (product: Product) => void;
  setPriceTier: (tier: PriceTier) => void;
  addManualItem: (name: string, price: number, counterId: string) => void;
  addByScannedCode: (code: string) => Product | undefined;
  findByScannedCode: (code: string) => Product | undefined;
  updateQuantity: (lineId: string, quantity: number) => void;
  removeLine: (lineId: string) => void;
  setDiscount: (discount: number) => void;
  setTaxRate: (taxRate: number) => void;
  canCompleteSale: (saleCart?: CartItem[]) => boolean;
  completeSale: (
    createdAt?: string,
    saleCart?: CartItem[],
    transactionId?: string,
    saleDiscount?: number
  ) => SalesLedgerEntry[];
  clearCart: () => void;
  setCartFromOpenOrder: (order: OpenOrder, items?: CartItem[]) => void;
}

function uniqueLineId(product: Product, variant?: ProductVariant, roundNumber = 1) {
  const lineId = [product.id, variant?.id ?? "base"].join(":");
  return roundNumber > 1 ? `${lineId}:round:${roundNumber}` : lineId;
}

export function calculateCartTotals(cart: CartItem[], discount: number, taxRate: number): CartTotals {
  // Whole-kyat rule: subtotal/discount keep 2dp (weighed goods and amount
  // discounts can be fractional), tax is whole kyat, and the final total
  // rounds to the nearest kyat (half up) because fractional kyat cannot be
  // settled in cash. The difference is exposed as roundingAdjustment
  // (|adjustment| <= 0.5) rather than hidden in discount or tax.
  const subtotal = roundToTwoDecimals(cart.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0));
  const boundedDiscount = roundToTwoDecimals(Math.max(0, Math.min(discount, subtotal)));
  const taxable = Math.max(0, subtotal - boundedDiscount);
  const tax = roundToWholeKyat(taxable * taxRate);
  const unroundedTotal = roundToTwoDecimals(taxable + tax);
  const total = roundToWholeKyat(unroundedTotal);
  return {
    subtotal,
    discount: boundedDiscount,
    tax,
    roundingAdjustment: roundToTwoDecimals(total - unroundedTotal),
    total
  };
}

function normalizedTaxRate(taxRate: number) {
  if (!Number.isFinite(taxRate)) {
    return 0;
  }

  return Math.min(1, Math.max(0, Math.round(taxRate * 10000) / 10000));
}

function applyPreset(preset: ShopPreset) {
  return {
    selectedPresetId: preset.id,
    enabledModules: supportedModules(preset.modules),
    counters: preset.counters,
    activeCounterId: "all"
  };
}

function tenantKeyForClient(client: ClientAccount | undefined) {
  return client?.storeId ?? client?.id ?? "local-demo";
}

function withTenant(products: Product[], tenantId: string, storeId?: string, branchId?: string) {
  return products.map((product) => ({
    ...product,
    tenantId,
    storeId,
    branchId: branchId ?? product.branchId
  }));
}

function localMainBranch(client: ClientAccount): Branch {
  const storeId = client.storeId ?? tenantKeyForClient(client);
  const now = new Date().toISOString();
  return {
    id: `main-${storeId}`,
    storeId,
    name: "Main branch",
    code: "MAIN",
    isActive: true,
    isDefault: true,
    createdAt: now,
    updatedAt: now
  };
}

function branchForState(state: Pick<POSState, "branches" | "activeBranchId">, client?: ClientAccount) {
  const storeId = client?.storeId ?? (client ? tenantKeyForClient(client) : undefined);
  const active = state.branches.find(
    (branch) => branch.id === state.activeBranchId && branch.isActive && (!storeId || branch.storeId === storeId)
  );
  return active ?? (client ? localMainBranch(client) : undefined);
}

function emptyTenantInventory(): TenantInventorySnapshot {
  return {
    products: [],
    inventoryMovements: [],
    salesLedger: []
  };
}

function cashierSafeInventory(snapshot: TenantInventorySnapshot): TenantInventorySnapshot {
  return {
    // Cashiers need sellable catalog data, but never a shop's unit cost or owner reports.
    products: snapshot.products.map((product) => ({
      ...product,
      cost: 0,
      // Security audit M5: FEFO lots carry unit cost + supplier name;
      // a cashier terminal must never persist them.
      lots: product.lots?.map((lot) => ({ ...lot, unitCost: undefined, supplierName: undefined }))
    })),
    inventoryMovements: [],
    salesLedger: []
  };
}

function cashierSafeClient(client: ClientAccount): ClientAccount {
  return {
    ...client,
    modules: supportedModules(client.modules),
    authUserId: undefined,
    ownerName: "",
    ownerEmail: "",
    notes: undefined,
    // A real terminal PIN never lives in browser storage. Only a local demo
    // client (explicit VITE_DEMO_MODE=true) keeps its demo PIN.
    cashierPin: client.storeId || client.provisionStatus === "provisioned" ? "" : client.cashierPin
  };
}

function cashierTenantInventory(tenantId: string, snapshot: TenantInventorySnapshot) {
  return {
    [tenantId]: cashierSafeInventory(snapshot)
  };
}

function seededTenantInventory(client: ClientAccount, seedProducts: Product[]): TenantInventorySnapshot {
  const tenantId = tenantKeyForClient(client);
  const branch = localMainBranch(client);
  return {
    products: withTenant(seedProducts, tenantId, client.storeId, branch.id),
    inventoryMovements: [],
    salesLedger: []
  };
}

function currentTenantInventory(state: POSState) {
  const client = state.clients.find((item) => item.id === state.activeClientId);
  const tenantId = tenantKeyForClient(client);
  const branch = branchForState(state, client);
  const visibleSnapshot: TenantInventorySnapshot = {
    products: state.products,
    inventoryMovements: state.inventoryMovements,
    salesLedger: state.salesLedger,
    activityTruncated: state.activityTruncated
  };

  return {
    tenantId,
    storeId: client?.storeId,
    branchId: branch?.id,
    tenantInventory: {
      ...state.tenantInventory,
      [tenantId]: visibleSnapshot
    }
  };
}

function branchStateForClient(
  client: ClientAccount,
  branchState?: Pick<POSState, "branches" | "activeBranchId">
) {
  const storeId = client.storeId ?? tenantKeyForClient(client);
  const matchingBranches = (branchState?.branches ?? []).filter(
    (branch) => branch.storeId === storeId && branch.isActive
  );
  const branches = matchingBranches.length ? matchingBranches : [localMainBranch(client)];
  const activeBranchId =
    branches.find((branch) => branch.id === branchState?.activeBranchId)?.id ??
    branches.find((branch) => branch.isDefault)?.id ??
    branches[0].id;
  return { branches, activeBranchId };
}

/**
 * The branch persisted with the cached catalog, when it really belongs to
 * this shop. Refresh must keep the terminal's real branch context instead
 * of resetting to a synthetic "Main branch"; authorization still comes
 * from the cashier session / owner sign-in, never from this cache.
 */
function persistedBranchForClient(
  branchState: Pick<POSState, "branches" | "activeBranchId"> | undefined,
  client: ClientAccount
): Branch {
  const storeId = client.storeId ?? tenantKeyForClient(client);
  const persisted = (branchState?.branches ?? []).find(
    (branch) =>
      branch &&
      typeof branch.id === "string" &&
      branch.id &&
      typeof branch.name === "string" &&
      branch.storeId === storeId &&
      branch.isActive !== false &&
      branch.id === branchState?.activeBranchId
  ) ?? (branchState?.branches ?? []).find(
    (branch) =>
      branch &&
      typeof branch.id === "string" &&
      branch.id &&
      typeof branch.name === "string" &&
      branch.storeId === storeId &&
      branch.isActive !== false
  );
  return persisted ? { ...persisted, isActive: true } : localMainBranch(client);
}

/**
 * Walk-in cart lines safe to persist across a power cut / browser restart
 * (audit section 8). Only plain lines: the discount is never persisted (a
 * manager-approved discount must not resurrect for the next cashier), a
 * held-order cart is never persisted (the held order itself is the durable
 * record; restoring its lines as a walk-in sale could double-sell), and
 * unitCost is stripped like the cashier-safe catalog cache (the server
 * re-derives cost at checkout). Locking hides the cart in a lockedCart
 * snapshot instead (U2); this walk-in form covers the browser dying
 * mid-sale and is folded into that snapshot when persisted.
 */
export function persistableCart(cart: CartItem[], activeOrderId: string): CartItem[] {
  if (activeOrderId) {
    return [];
  }
  return cart.slice(0, 200).map((item) => ({ ...item, unitCost: undefined }));
}

/** Validate a persisted cart before restoring it; corrupt lines drop out. */
export function restoredCart(value: unknown): CartItem[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter(
      (item): item is CartItem =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as CartItem).lineId === "string" &&
        typeof (item as CartItem).productId === "string" &&
        typeof (item as CartItem).productName === "string" &&
        Number.isFinite((item as CartItem).unitPrice) &&
        (item as CartItem).unitPrice >= 0 &&
        Number.isFinite((item as CartItem).quantity) &&
        (item as CartItem).quantity > 0
    )
    .slice(0, 200)
    .map((item) => ({ ...item, unitCost: undefined, roundNumber: 1 }));
}

export const LOCKED_CART_MAX_AGE_MS = 12 * 60 * 60 * 1000;

/** Validate a persisted locked cart; corrupt snapshots drop out. */
export function restoredLockedCart(value: unknown): LockedCart | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<LockedCart>;
  const items = restoredCart(raw.items).map((item, index) => ({
    ...item,
    roundNumber: Array.isArray(raw.items) ? (raw.items[index]?.roundNumber ?? 1) : 1
  }));
  if (!items.length || typeof raw.savedAt !== "string" || !Number.isFinite(new Date(raw.savedAt).getTime())) {
    return null;
  }
  return {
    items,
    ownerKey: typeof raw.ownerKey === "string" ? raw.ownerKey : "",
    savedAt: raw.savedAt,
    activeOrderId: typeof raw.activeOrderId === "string" ? raw.activeOrderId : "",
    activeOrderRound:
      typeof raw.activeOrderRound === "number" && raw.activeOrderRound >= 1 ? raw.activeOrderRound : 1
  };
}

function snapshotLockedCart(
  cart: CartItem[],
  ownerKey: string,
  activeOrderId: string,
  activeOrderRound: number
): LockedCart | null {
  if (!cart.length) return null;
  return {
    items: cart.slice(0, 200).map((item) => ({ ...item, unitCost: undefined })),
    ownerKey,
    savedAt: new Date().toISOString(),
    activeOrderId,
    activeOrderRound
  };
}

type UnlockMode = "cashier" | "owner" | "admin" | "demo";

/**
 * Decide what an unlock does with the hidden cart. Same identity restores
 * it; a different cashier clears it; an owner visit keeps a cashier's cart
 * hidden (and vice versa) so neither destroys the other's sale; admin and
 * expired snapshots clear. Unknown-owner snapshots (demo/local, or a
 * pre-U2 persisted cart) restore for the first unlock — the lock screen's
 * same-cashier gate and explicit logout still guard managed terminals.
 */
function lockedCartOnUnlock(
  state: Pick<POSState, "lockedCart">,
  ownerKey: string | undefined,
  mode: UnlockMode
): Pick<POSState, "cart" | "activeOrderId" | "activeOrderRound" | "lockedCart" | "cartOwnerKey"> {
  const empty = { cart: [], activeOrderId: "", activeOrderRound: 1, cartOwnerKey: ownerKey ?? "" };
  const locked = state.lockedCart;
  if (mode === "admin") {
    return { ...empty, lockedCart: null };
  }
  if (!locked) {
    return { ...empty, lockedCart: null };
  }
  if (Date.now() - new Date(locked.savedAt).getTime() > LOCKED_CART_MAX_AGE_MS) {
    return { ...empty, lockedCart: null };
  }
  const restore =
    locked.ownerKey === "" ||
    (ownerKey !== undefined && locked.ownerKey === ownerKey) ||
    (mode === "cashier" && ownerKey === undefined) ||
    mode === "demo";
  if (restore) {
    return {
      cart: locked.items,
      activeOrderId: locked.activeOrderId,
      activeOrderRound: locked.activeOrderRound,
      lockedCart: null,
      cartOwnerKey: ownerKey ?? locked.ownerKey
    };
  }
  if (mode === "cashier" && locked.ownerKey.startsWith("cashier:")) {
    // A different cashier is taking over: the previous sale is gone, not
    // handed over. (Logout clears earlier; this is the backstop.)
    return { ...empty, lockedCart: null };
  }
  return { ...empty, lockedCart: locked };
}

function applyClient(
  client: ClientAccount,
  cashierName?: string,
  tenantData: TenantInventorySnapshot = emptyTenantInventory(),
  branchState?: Pick<POSState, "branches" | "activeBranchId">
) {
  const { branches, activeBranchId } = branchStateForClient(client, branchState);
  return {
    activeClientId: client.id,
    storeName: client.businessName,
    cashierName: cashierName ?? "Cashier 01",
    selectedPresetId: client.presetId,
    enabledModules: supportedModules(client.modules),
    counters: client.counters,
    branches,
    activeBranchId,
    activeCounterId: "all",
    products: tenantData.products,
    inventoryMovements: tenantData.inventoryMovements,
    salesLedger: tenantData.salesLedger,
    activityTruncated: tenantData.activityTruncated ?? false,
    cart: [],
    activeOrderId: "",
    activeOrderRound: 1,
    discount: 0,
    priceTier: "retail" as PriceTier,
    discountApproval: null,
    manualApproval: null,
    priceCheckMode: false
  };
}

function trialEndFromDays(days: number) {
  const date = new Date();
  date.setDate(date.getDate() + Math.max(0, days));
  return date.toISOString();
}

function boundedNumber(value: number, fallback = 0) {
  return Number.isFinite(value) ? value : fallback;
}

function productColor(seed: string) {
  const palette = ["#0f766e", "#2563eb", "#d946ef", "#f59e0b", "#64748b", "#16a34a", "#0ea5e9"];
  const total = seed.split("").reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return palette[total % palette.length];
}

function normalizedTrackingModes(modes: TrackingMode[] | undefined): TrackingMode[] {
  const allowed: TrackingMode[] = ["simple", "variant", "batch", "expiry", "serial", "warranty"];
  const uniqueModes = Array.from(new Set((modes ?? []).filter((mode): mode is TrackingMode => allowed.includes(mode))));
  return uniqueModes.length ? uniqueModes : ["simple"];
}

function movementFor(
  product: Product,
  quantityChange: number,
  quantityAfter: number,
  reason: string,
  tenantId?: string,
  storeId?: string,
  branchId?: string,
  details: Partial<Pick<InventoryMovement, "movementType" | "unitCost" | "reference" | "supplierId" | "supplierName" | "lotId" | "batchNumber" | "expiryDate">> = {}
): InventoryMovement {
  return {
    id: crypto.randomUUID(),
    tenantId,
    storeId,
    branchId,
    productId: product.id,
    productName: product.name,
    sku: product.sku,
    counterId: product.counterId,
    movementType: details.movementType ?? (quantityChange >= 0 ? "receive" : "adjustment"),
    quantityChange,
    quantityAfter,
    unitCost: details.unitCost ?? product.cost,
    reason,
    reference: details.reference?.trim() || undefined,
    supplierId: details.supplierId,
    supplierName: details.supplierName?.trim() || undefined,
    lotId: details.lotId,
    batchNumber: details.batchNumber?.trim() || undefined,
    expiryDate: details.expiryDate || undefined,
    createdAt: new Date().toISOString()
  };
}

/** Sellable units for a product: expired-lot units excluded unless overridden. */
export function sellableQuantity(product: Product, expiryOverride = false): number {
  const summary = expirySummary(product, yangonBusinessDate(), product.expiryAlertDays ?? DEFAULT_EXPIRY_ALERT_DAYS);
  return expiryOverride ? product.stock : summary.sellableQty;
}

function depleteLotsFefo(product: Product, quantity: number) {
  if (!product.lots?.length || quantity <= 0) return product.lots;
  let remaining = quantity;
  const depleted = new Map<string, number>();
  for (const lot of fefoLots(product.lots)) {
    if (remaining <= 0) break;
    const take = Math.min(lot.quantity, remaining);
    depleted.set(lot.id, lot.quantity - take);
    remaining -= take;
  }
  return product.lots
    .map((lot) => ({ ...lot, quantity: depleted.get(lot.id) ?? lot.quantity }))
    .filter((lot) => lot.quantity > 0);
}

function canFulfillCart(products: Product[], cart: CartItem[], expiryOverrideProductIds: string[] = []) {
  const productQuantities = new Map<string, number>();
  const variantQuantities = new Map<string, number>();

  for (const line of cart) {
    if (!Number.isFinite(line.quantity) || line.quantity <= 0 || !Number.isFinite(line.unitPrice) || line.unitPrice < 0) {
      return false;
    }

    if (line.productId === "manual") {
      continue;
    }

    productQuantities.set(line.productId, (productQuantities.get(line.productId) ?? 0) + lineBaseQuantity(line));
    if (line.variantId) {
      variantQuantities.set(line.variantId, (variantQuantities.get(line.variantId) ?? 0) + line.quantity);
    }
  }

  for (const [productId, requestedQuantity] of productQuantities) {
    const product = products.find((item) => item.id === productId);
    if (!product || sellableQuantity(product, expiryOverrideProductIds.includes(productId)) < requestedQuantity) {
      return false;
    }
  }

  for (const [variantId, requestedQuantity] of variantQuantities) {
    const variant = products.flatMap((product) => product.variants ?? []).find((item) => item.id === variantId);
    if (!variant || variant.stock < requestedQuantity) {
      return false;
    }
  }

  return true;
}

export function canClientOpen(client: ClientAccount | undefined) {
  if (!client?.isActive) {
    return false;
  }
  // U4b billing: suspended/cancelled, or past period end + grace, cannot
  // open. Absent billing fields (pre-migration) fall back to trial end.
  return subscriptionAllowsOpen(client);
}

/**
 * A persisted local-only client is demo residue. Outside explicit demo mode
 * it must not be restored onto a production terminal (fail closed); only a
 * provisioned shop client is restorable there.
 */
function restorablePersistedClient(clients: ClientAccount[], activeClientId: string | undefined) {
  const candidate = clients.find((client) => client.id === activeClientId) ?? clients[0];
  if (!candidate) {
    return undefined;
  }
  if (!IS_DEMO_MODE && !candidate.storeId && candidate.provisionStatus !== "provisioned") {
    return undefined;
  }
  return candidate;
}

function emptyPersistedSession(previous: Partial<POSState>) {
  return {
    selectedPresetId: defaultPreset.id,
    storeName: "NexaMint POS",
    cashierName: previous.cashierName ?? "Cashier 01",
    activeClientId: "",
    clients: [] as ClientAccount[],
    enabledModules: defaultPreset.modules,
    counters: defaultPreset.counters,
    branches: [] as Branch[],
    activeBranchId: "",
    products: [] as Product[],
    inventoryMovements: [],
    salesLedger: [],
    tenantInventory: {},
    activeCounterId: "all",
    cart: [],
    lockedCart: null,
    cartOwnerKey: "",
    discountApproval: null, manualApproval: null,
    priceCheckMode: false,
    activeOrderId: "",
    activeOrderRound: 1,
    discount: 0,
    priceTier: "retail" as PriceTier,
    taxRate: 0,
    forceOffline: previous.forceOffline ?? false,
    demoAdminPin: "",
    isUnlocked: false,
    sessionRole: "client" as SessionRole
  };
}


/**
 * Coalesced persist storage. Zustand persist stringifies + synchronously
 * writes localStorage on EVERY store set — including search keystrokes and
 * cart qty taps — and the persisted snapshot carries the whole catalog.
 * On a 1,000-SKU shop that is ~1MB of JSON per tap on till hardware.
 * Writes are coalesced for 400ms and flushed immediately when the page is
 * hidden/unloaded, so power-cut cart recovery keeps its semantics while
 * typing/tapping stops paying the full write each time.
 */
const PERSIST_COALESCE_MS = 400;
let pendingPersist: { name: string; value: string } | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function flushPendingPersist() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!pendingPersist) return;
  const { name, value } = pendingPersist;
  pendingPersist = null;
  try {
    window.localStorage.setItem(name, value);
  } catch {
    // Storage full/blocked: the in-memory store remains the source of truth.
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", flushPendingPersist);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushPendingPersist();
  });
}

const coalescedStorage: StateStorage = {
  getItem: (name) => window.localStorage.getItem(name),
  setItem: (name, value) => {
    pendingPersist = { name, value };
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(flushPendingPersist, PERSIST_COALESCE_MS);
  },
  removeItem: (name) => {
    if (pendingPersist?.name === name) pendingPersist = null;
    window.localStorage.removeItem(name);
  }
};

export const usePOSStore = create<POSState>()(
  persist(
    (set, get) => ({
      tenantInventory: {},
      storeName: "NexaMint POS",
      cashierName: "Cashier 01",
      isUnlocked: false,
      sessionRole: "client",
      activeClientId: "",
      clients: [],
      selectedPresetId: defaultPreset.id,
      enabledModules: defaultPreset.modules,
      counters: defaultPreset.counters,
      branches: [],
      activeBranchId: "",
      products: [],
      inventoryMovements: [],
      salesLedger: [],
      activityTruncated: false,
      activeCounterId: "all",
      search: "",
      cart: [],
      lockedCart: null,
      cartOwnerKey: "",
      discountApproval: null, manualApproval: null,
      priceCheckMode: false,
      expiryOverrideProductIds: [],
      activeOrderId: "",
      activeOrderRound: 1,
      discount: 0,
    priceTier: "retail" as PriceTier,
      taxRate: 0,
      forceOffline: false,
      demoAdminPin: "",
      setStoreProfile: (storeName, cashierName) =>
        set({
          storeName: storeName.trim() || "NexaMint POS Store",
          cashierName: cashierName.trim() || "Cashier"
        }),
      unlockWithPin: (pin) => {
        const state = get();
        const client = state.clients.find((item) => item.id === state.activeClientId);
        const isRemoteClient = Boolean(client?.storeId && client.provisionStatus === "provisioned");
        const isValid = Boolean(
          IS_DEMO_MODE && !isRemoteClient && canClientOpen(client) && pin !== "" && client?.cashierPin !== "" && pin === client?.cashierPin
        );
        if (isValid) {
          const saved = currentTenantInventory(state);
          const tenantId = tenantKeyForClient(client);
          const tenantData = saved.tenantInventory[tenantId] ?? emptyTenantInventory();
          set({
            tenantInventory: cashierTenantInventory(tenantId, tenantData),
            clients: client ? [cashierSafeClient(client)] : [],
            ...(client
              ? applyClient(cashierSafeClient(client), state.cashierName, cashierSafeInventory(tenantData), state)
              : {}),
            ...lockedCartOnUnlock(state, undefined, "demo"),
            isUnlocked: true,
            sessionRole: "client",
            taxRate: 0
          });
        }
        return isValid;
      },
      unlockClientSession: (clientId, pin) => {
        const state = get();
        const client = state.clients.find((item) => item.id === clientId);
        const isRemoteClient = Boolean(client?.storeId && client.provisionStatus === "provisioned");
        const isValid = Boolean(
          IS_DEMO_MODE && !isRemoteClient && canClientOpen(client) && pin !== "" && client?.cashierPin !== "" && pin === client?.cashierPin
        );
        if (isValid && client) {
          const saved = currentTenantInventory(state);
          const tenantId = tenantKeyForClient(client);
          const tenantData = saved.tenantInventory[tenantId] ?? emptyTenantInventory();
          set({
            tenantInventory: cashierTenantInventory(tenantId, tenantData),
            clients: [cashierSafeClient(client)],
            ...applyClient(cashierSafeClient(client), state.cashierName, cashierSafeInventory(tenantData), state),
            ...lockedCartOnUnlock(state, undefined, "demo"),
            isUnlocked: true,
            sessionRole: "client",
            taxRate: 0
          });
        }
        return isValid;
      },
      unlockVerifiedClientSession: (clientId, cashierId) => {
        const state = get();
        const client = state.clients.find((item) => item.id === clientId);
        if (!canClientOpen(client) || !client) {
          return false;
        }

        const saved = currentTenantInventory(state);
        const tenantId = tenantKeyForClient(client);
        const tenantData = saved.tenantInventory[tenantId] ?? emptyTenantInventory();
        set({
          tenantInventory: cashierTenantInventory(tenantId, tenantData),
          clients: [cashierSafeClient(client)],
          ...applyClient(cashierSafeClient(client), state.cashierName, cashierSafeInventory(tenantData), state),
          ...lockedCartOnUnlock(state, cashierId ? `cashier:${cashierId}` : undefined, "cashier"),
          isUnlocked: true,
          sessionRole: "client",
          taxRate: 0
        });
        return true;
      },
      unlockShopOwnerSession: (clientId) => {
        const state = get();
        const client = state.clients.find((item) => item.id === clientId);
        if (!canClientOpen(client) || !client) {
          return false;
        }

        const saved = currentTenantInventory(state);
        const tenantId = tenantKeyForClient(client);
        const tenantData = saved.tenantInventory[tenantId] ?? emptyTenantInventory();
        set({
          tenantInventory: { [tenantId]: tenantData },
          ...applyClient(client, state.cashierName, tenantData, state),
          ...lockedCartOnUnlock(state, `owner:${clientId}`, "owner"),
          isUnlocked: true,
          sessionRole: "shop_owner"
        });
        return true;
      },
      unlockAdmin: (pin) => {
        const isValid = IS_DEMO_MODE && get().demoAdminPin !== "" && pin === get().demoAdminPin;
        if (isValid) {
          set((state) => {
            const activeClient = state.clients.find((client) => client.id === state.activeClientId);
            const saved = currentTenantInventory(state);
            const tenantData = activeClient
              ? cashierSafeInventory(saved.tenantInventory[tenantKeyForClient(activeClient)] ?? emptyTenantInventory())
              : emptyTenantInventory();
            return {
              tenantInventory: activeClient ? cashierTenantInventory(tenantKeyForClient(activeClient), tenantData) : {},
              ...(activeClient ? applyClient(activeClient, state.cashierName, tenantData, state) : {}),
              ...lockedCartOnUnlock(state, undefined, "admin"),
              isUnlocked: true,
              sessionRole: "super_admin"
            };
          });
        }
        return isValid;
      },
      unlockAdminSession: () =>
        set((state) => {
          const activeClient = state.clients.find((client) => client.id === state.activeClientId);
          const saved = currentTenantInventory(state);
          const tenantData = activeClient
            ? cashierSafeInventory(saved.tenantInventory[tenantKeyForClient(activeClient)] ?? emptyTenantInventory())
            : emptyTenantInventory();
          return {
            tenantInventory: activeClient ? cashierTenantInventory(tenantKeyForClient(activeClient), tenantData) : {},
            ...(activeClient ? applyClient(activeClient, state.cashierName, tenantData, state) : {}),
            ...lockedCartOnUnlock(state, undefined, "admin"),
            isUnlocked: true,
            sessionRole: "super_admin"
          };
        }),
      seedDemoData: (demoClients, demoProducts, adminPin) => {
        // Demo seed data is dynamically imported by main.tsx only when
        // VITE_DEMO_MODE=true and Supabase is not configured, so demo clients,
        // products, and PINs are compiled out of normal production builds.
        if (!IS_DEMO_MODE) {
          return;
        }
        set((state) => {
          // Never overwrite a real provisioned shop that happens to be cached
          // on this browser; demo seeding is for local evaluation only.
          if (state.clients.some((client) => client.storeId || client.provisionStatus === "provisioned")) {
            return { demoAdminPin: adminPin };
          }
          const existingIds = new Set(state.clients.map((client) => client.id));
          const clients = [
            ...state.clients,
            ...demoClients.filter((client) => !existingIds.has(client.id)).map(cashierSafeClient)
          ];
          const tenantInventory = { ...state.tenantInventory };
          for (const client of clients) {
            const tenantId = tenantKeyForClient(client);
            if (!tenantInventory[tenantId]) {
              tenantInventory[tenantId] = cashierSafeInventory(seededTenantInventory(client, demoProducts));
            }
          }
          const activeClient = clients.find((client) => client.id === state.activeClientId) ?? clients[0];
          if (!activeClient) {
            return { demoAdminPin: adminPin, clients, tenantInventory };
          }
          const tenantData = tenantInventory[tenantKeyForClient(activeClient)] ?? emptyTenantInventory();
          const keepPersistedCatalog = state.activeClientId === activeClient.id && state.products.length > 0;
          return {
            demoAdminPin: adminPin,
            clients,
            tenantInventory,
            ...(keepPersistedCatalog
              ? {}
              : applyClient(activeClient, state.cashierName, tenantData, state))
          };
        });
      },
      lockTerminal: (options) =>
        set((state) => {
          const activeTenant = currentTenantInventory(state);
          const activeClient = state.clients.find((client) => client.id === state.activeClientId);
          const safeInventory = cashierSafeInventory({
            products: state.products,
            inventoryMovements: state.inventoryMovements,
            salesLedger: state.salesLedger
          });

          return {
            products: safeInventory.products,
            inventoryMovements: safeInventory.inventoryMovements,
            salesLedger: safeInventory.salesLedger,
            tenantInventory: activeClient ? cashierTenantInventory(activeTenant.tenantId, safeInventory) : {},
            clients: activeClient ? [cashierSafeClient(activeClient)] : [],
            isUnlocked: false,
            sessionRole: "client",
            // U2: the sale survives Lock/idle hidden in lockedCart; the
            // visible cart is empty while locked. Logout/admin/expiry
            // clear it via clearLockedCart. An empty visible cart never
            // overwrites a hidden one (owner visit over a cashier sale).
            lockedCart: options?.clearLockedCart
              ? null
              : (snapshotLockedCart(
                  state.cart,
                  options?.ownerKey ?? state.cartOwnerKey,
                  state.activeOrderId,
                  state.activeOrderRound
                ) ?? state.lockedCart),
            cartOwnerKey: "",
            discountApproval: null, manualApproval: null,
            cart: [],
            activeOrderId: "",
            activeOrderRound: 1,
            discount: 0,
            taxRate: 0
          };
        }),
      clearLockedCart: () => set({ lockedCart: null }),
      setDiscountApproval: (approval) => set({ discountApproval: approval }),
      setManualApproval: (approval) => set({ manualApproval: approval }),
      setPriceCheckMode: (enabled) => set({ priceCheckMode: enabled }),
      approveExpiredSale: (productId) =>
        set((state) => ({
          expiryOverrideProductIds: state.expiryOverrideProductIds.includes(productId)
            ? state.expiryOverrideProductIds
            : [...state.expiryOverrideProductIds, productId]
        })),
      setPreset: (presetId) => {
        const preset = shopPresets.find((item) => item.id === presetId) ?? defaultPreset;
        set(applyPreset(preset));
      },
      setActiveClient: (clientId) => {
        const state = get();
        const client = state.clients.find((item) => item.id === clientId) ?? state.clients[0];
        if (!client) {
          return;
        }
        const saved = currentTenantInventory(state);
        const tenantData = saved.tenantInventory[tenantKeyForClient(client)] ?? emptyTenantInventory();
        const branch = localMainBranch(client);
        set({
          // Switching shops is a data boundary. A branch catalog is reloaded from
          // Supabase instead of reusing a browser cache from another shop.
          tenantInventory: { [tenantKeyForClient(client)]: tenantData },
          ...applyClient(client, state.cashierName, tenantData),
          lockedCart: null,
          cartOwnerKey: "",
          branches: [branch],
          activeBranchId: branch.id,
          taxRate: 0
        });
      },
      setBranches: (branches, preferredBranchId) =>
        set((state) => {
          const client = state.clients.find((item) => item.id === state.activeClientId);
          const storeId = client?.storeId ?? tenantKeyForClient(client);
          const safeBranches = branches.filter((branch) => branch.storeId === storeId && branch.isActive);
          const availableBranches = safeBranches.length ? safeBranches : client ? [localMainBranch(client)] : [];
          const nextBranch =
            availableBranches.find((branch) => branch.id === preferredBranchId) ??
            availableBranches.find((branch) => branch.id === state.activeBranchId) ??
            availableBranches.find((branch) => branch.isDefault) ??
            availableBranches[0];

          if (!nextBranch) {
            return { branches: [], activeBranchId: "", products: [], inventoryMovements: [], salesLedger: [], cart: [], lockedCart: null, discountApproval: null, manualApproval: null, activeOrderId: "", activeOrderRound: 1 };
          }

          if (nextBranch.id === state.activeBranchId) {
            return { branches: availableBranches, activeBranchId: nextBranch.id };
          }

          const activeTenant = currentTenantInventory(state);
          return {
            branches: availableBranches,
            activeBranchId: nextBranch.id,
            products: [],
            inventoryMovements: [],
            salesLedger: [],
            cart: [],
            lockedCart: null,
            discountApproval: null, manualApproval: null,
            activeOrderId: "",
            activeOrderRound: 1,
            discount: 0,
            activeCounterId: "all",
            search: "",
            // Never reuse the prior branch's snapshot if a branch changes.
            tenantInventory: { [activeTenant.tenantId]: emptyTenantInventory() }
          };
        }),
      setActiveBranch: (branchId) =>
        set((state) => {
          const nextBranch = state.branches.find((branch) => branch.id === branchId && branch.isActive);
          if (!nextBranch || nextBranch.id === state.activeBranchId) {
            return {};
          }

          const activeTenant = currentTenantInventory(state);
          return {
            activeBranchId: nextBranch.id,
            products: [],
            inventoryMovements: [],
            salesLedger: [],
            cart: [],
            lockedCart: null,
            discountApproval: null, manualApproval: null,
            activeOrderId: "",
            activeOrderRound: 1,
            discount: 0,
            activeCounterId: "all",
            search: "",
            // Failing closed is intentional: the next branch data must be fetched
            // using an owner or terminal session that is authorized for that branch.
            tenantInventory: { [activeTenant.tenantId]: emptyTenantInventory() }
          };
        }),
      createClient: (input) => {
        const preset = shopPresets.find((item) => item.id === input.presetId) ?? defaultPreset;
        const now = new Date().toISOString();
        const client: ClientAccount = {
          id: `client-${crypto.randomUUID()}`,
          businessName: input.businessName.trim(),
          ownerName: input.ownerName.trim(),
          ownerEmail: input.ownerEmail.trim(),
          plan: input.plan,
          presetId: input.presetId,
          modules: supportedModules(input.modules.length ? input.modules : preset.modules),
          counters: preset.counters,
          monthlyPrice: input.monthlyPrice,
          setupFee: input.setupFee,
          trialEndsAt: trialEndFromDays(input.trialDays),
          isActive: true,
          cashierPin: input.cashierPin,
          provisionStatus: "local",
          notes: input.notes?.trim(),
          createdAt: now,
          updatedAt: now
        };

        set((state) => {
          const saved = currentTenantInventory(state);
          const tenantData = emptyTenantInventory();
          return {
            tenantInventory: {
              ...saved.tenantInventory,
              [tenantKeyForClient(client)]: tenantData
            },
            clients: [client, ...state.clients],
            ...applyClient(client, state.cashierName, tenantData, state),
            lockedCart: null,
            cartOwnerKey: "",
            taxRate: 0
          };
        });
        return client;
      },
      mergeClients: (incomingClients) =>
        set((state) => {
          const merged = [...state.clients];
          for (const rawIncomingClient of incomingClients) {
            const incomingClient = {
              ...rawIncomingClient,
              modules: supportedModules(rawIncomingClient.modules)
            };
            const matchIndex = merged.findIndex(
              (client) =>
                client.id === incomingClient.id ||
                Boolean(client.storeId && incomingClient.storeId && client.storeId === incomingClient.storeId) ||
                client.ownerEmail === incomingClient.ownerEmail
            );
            if (matchIndex >= 0) {
              merged[matchIndex] = {
                ...merged[matchIndex],
                ...incomingClient,
                cashierPin:
                  incomingClient.provisionStatus === "provisioned"
                    ? ""
                    : incomingClient.cashierPin || merged[matchIndex].cashierPin
              };
            } else {
              merged.unshift(incomingClient);
            }
          }

          const saved = currentTenantInventory(state);
          const activeClient = merged.find((client) => client.id === state.activeClientId) ?? merged[0];
          const tenantData = activeClient
            ? saved.tenantInventory[tenantKeyForClient(activeClient)] ?? emptyTenantInventory()
            : emptyTenantInventory();
          return {
            tenantInventory: saved.tenantInventory,
            clients: merged,
            ...(activeClient ? applyClient(activeClient, state.cashierName, tenantData, state) : {}),
            ...(activeClient && activeClient.id !== state.activeClientId
              ? { lockedCart: null, cartOwnerKey: "" }
              : {})
          };
        }),
      refreshActiveClientProfile: (incoming) =>
        set((state) => {
          if (incoming.id !== state.activeClientId) return {};
          const clients = state.clients.map((client) =>
            client.id === incoming.id
              ? { ...client, ...incoming, cashierPin: client.cashierPin }
              : client
          );
          return {
            clients,
            counters: incoming.counters?.length ? incoming.counters : state.counters,
            enabledModules: supportedModules(incoming.modules),
            storeName: incoming.businessName || state.storeName
          };
        }),
      replaceClientsForSession: (incomingClients) =>
        set((state) => {
          const saved = currentTenantInventory(state);
          const supportedClients = incomingClients.map((client) => ({
            ...client,
            modules: supportedModules(client.modules)
          }));
          const activeClient = supportedClients[0];
          const tenantData = activeClient
            ? saved.tenantInventory[tenantKeyForClient(activeClient)] ?? emptyTenantInventory()
            : emptyTenantInventory();
          return {
            // A session refresh is a trust boundary. Keep only its active shop's
            // cached catalog rather than leaving another shop's local data resident.
            tenantInventory: activeClient
              ? { [tenantKeyForClient(activeClient)]: tenantData }
              : {},
            clients: supportedClients,
            ...(activeClient
              ? applyClient(activeClient, state.cashierName, tenantData, state)
              : {
                  activeClientId: "",
                  storeName: "NexaMint POS",
                  selectedPresetId: defaultPreset.id,
                  enabledModules: defaultPreset.modules,
                  counters: defaultPreset.counters,
                  activeCounterId: "all",
                  products: [],
                  inventoryMovements: [],
                  salesLedger: [],
                  cart: [],
                  activeOrderId: "",
                  activeOrderRound: 1,
                  discount: 0,
                  taxRate: 0
                })
          };
        }),
      updateClientModules: (clientId, modules) =>
        set((state) => {
          const supported = supportedModules(modules);
          const clients = state.clients.map((client) =>
            client.id === clientId ? { ...client, modules: supported, updatedAt: new Date().toISOString() } : client
          );
          const saved = currentTenantInventory(state);
          const activeClient = clients.find((client) => client.id === state.activeClientId);
          const tenantData = activeClient
            ? saved.tenantInventory[tenantKeyForClient(activeClient)] ?? emptyTenantInventory()
            : emptyTenantInventory();
          return {
            tenantInventory: saved.tenantInventory,
            clients,
            ...(activeClient ? applyClient(activeClient, state.cashierName, tenantData, state) : {})
          };
        }),
      toggleClientActive: (clientId) =>
        set((state) => ({
          clients: state.clients.map((client) =>
            client.id === clientId
              ? { ...client, isActive: !client.isActive, updatedAt: new Date().toISOString() }
              : client
          )
        })),
      updateClientPlan: (clientId, values) =>
        set((state) => ({
          clients: state.clients.map((client) =>
            client.id === clientId ? { ...client, ...values, updatedAt: new Date().toISOString() } : client
          )
        })),
      updateClientProvisioning: (clientId, values) =>
        set((state) => ({
          clients: state.clients.map((client) =>
            client.id === clientId ? { ...client, ...values, updatedAt: new Date().toISOString() } : client
          )
        })),
      toggleModule: (module) =>
        set((state) => {
          if (!supportedModules([module]).includes(module)) {
            return {};
          }
          const hasModule = state.enabledModules.includes(module);
          const requestedModules = hasModule
            ? state.enabledModules.filter((item) => item !== module)
            : [...state.enabledModules, module];
          const enabledModules = supportedModules(requestedModules);
          const clients = state.clients.map((client) =>
            client.id === state.activeClientId
              ? { ...client, modules: enabledModules, updatedAt: new Date().toISOString() }
              : client
          );
          return { enabledModules, clients };
        }),
      createCounter: (input) => {
        let createdCounter: Counter = {
          id: crypto.randomUUID(),
          name: input.name.trim() || "New Counter",
          accent: input.accent || productColor(input.name || "counter")
        };

        set((state) => {
          const activeClient = state.clients.find((client) => client.id === state.activeClientId);
          const existing = state.counters.find(
            (counter) => counter.name.trim().toLowerCase() === createdCounter.name.toLowerCase()
          );
          if (existing) {
            createdCounter = existing;
            return {};
          }

          const counters = [...state.counters, createdCounter];
          const clients = state.clients.map((client) =>
            client.id === activeClient?.id ? { ...client, counters, updatedAt: new Date().toISOString() } : client
          );
          return { counters, clients };
        });

        return createdCounter;
      },
      updateCounter: (counterId, values) =>
        set((state) => {
          const activeClient = state.clients.find((client) => client.id === state.activeClientId);
          const counters = state.counters.map((counter) =>
            counter.id === counterId
              ? {
                  ...counter,
                  name: values.name?.trim() || counter.name,
                  accent: values.accent || counter.accent
                }
              : counter
          );
          const clients = state.clients.map((client) =>
            client.id === activeClient?.id ? { ...client, counters, updatedAt: new Date().toISOString() } : client
          );
          return { counters, clients };
        }),
      deleteCounter: (counterId) =>
        set((state) => {
          if (state.counters.length <= 1) {
            return {};
          }

          const activeClient = state.clients.find((client) => client.id === state.activeClientId);
          const counters = state.counters.filter((counter) => counter.id !== counterId);
          const fallbackCounterId = counters[0]?.id ?? "general";
          const products = state.products.map((product) =>
            product.counterId === counterId ? { ...product, counterId: fallbackCounterId } : product
          );
          const clients = state.clients.map((client) =>
            client.id === activeClient?.id ? { ...client, counters, updatedAt: new Date().toISOString() } : client
          );
          const tenantId = tenantKeyForClient(activeClient);

          return {
            counters,
            clients,
            products,
            activeCounterId: state.activeCounterId === counterId ? "all" : state.activeCounterId,
            tenantInventory: {
              ...state.tenantInventory,
              [tenantId]: {
                products,
                inventoryMovements: state.inventoryMovements,
                salesLedger: state.salesLedger
              }
            }
          };
        }),
      setActiveCounter: (activeCounterId) => set({ activeCounterId }),
      setSearch: (search) => set({ search }),
      setForceOffline: (forceOffline) => set({ forceOffline }),
      createProduct: (input) => {
        const state = get();
        const activeTenant = currentTenantInventory(state);
        const name = input.name.trim();
        const sku = input.sku.trim();
        const category = input.category.trim() || "General";
        const stock = Math.max(0, boundedNumber(input.stock));
        const cost = Math.max(0, boundedNumber(input.cost));
        const product: Product = {
          id: input.id ?? crypto.randomUUID(),
          tenantId: activeTenant.tenantId,
          storeId: activeTenant.storeId,
          branchId: activeTenant.branchId,
          name,
          nameMm: input.nameMm?.trim() || undefined,
          sku,
          barcode: input.barcode?.trim() || undefined,
          qrCode: input.qrCode?.trim() || undefined,
          counterId: input.counterId,
          category,
          price: Math.max(0, boundedNumber(input.price)),
          cost,
          stock,
          lowStockThreshold: Math.max(0, boundedNumber(input.lowStockThreshold)),
          trackingModes: normalizedTrackingModes(input.openingExpiryDate ? [...(input.trackingModes ?? []), "expiry"] : input.trackingModes),
          unitLabel: input.unitLabel?.trim() || "pcs",
          shelfCode: input.shelfCode?.trim() || undefined,
          wholesalePrice: input.wholesalePrice,
          packLabel: input.packLabel?.trim() || undefined,
          packSize: input.packSize,
          packPrice: input.packPrice,
          packBarcode: input.packBarcode?.trim() || undefined,
          openingExpiryDate: input.openingExpiryDate || undefined,
          // Opening stock with an expiry date is a dated FEFO lot from the
          // start, locally and (via the create sync plan) on the server.
          lots:
            input.openingExpiryDate && stock > 0
              ? [
                  {
                    id: `opening-${sku}`,
                    expiryDate: input.openingExpiryDate,
                    quantity: stock,
                    branchId: activeTenant.branchId,
                    unitCost: cost
                  }
                ]
              : undefined,
          color: input.color || productColor(`${name}-${sku}`)
        };

        const openingMovement = stock > 0
          ? movementFor(
              product,
              stock,
              stock,
              "Opening stock",
              activeTenant.tenantId,
              activeTenant.storeId,
              activeTenant.branchId
            )
          : undefined;
        set((state) => ({
          products: [product, ...state.products],
          inventoryMovements: openingMovement ? [openingMovement, ...state.inventoryMovements] : state.inventoryMovements,
          tenantInventory: {
            ...activeTenant.tenantInventory,
            [activeTenant.tenantId]: {
              products: [product, ...state.products],
              inventoryMovements: openingMovement ? [openingMovement, ...state.inventoryMovements] : state.inventoryMovements,
              salesLedger: state.salesLedger
            }
          }
        }));
        return product;
      },
      updateProduct: (productId, input) => {
        let updatedProduct: Product | undefined;

        set((state) => {
          const activeTenant = currentTenantInventory(state);
          const products = state.products.map((product) => {
            if (product.id !== productId) {
              return product;
            }

            updatedProduct = {
              ...product,
              name: input.name.trim(),
              nameMm: input.nameMm?.trim() || undefined,
              sku: input.sku.trim(),
              barcode: input.barcode?.trim() || undefined,
              qrCode: input.qrCode?.trim() || undefined,
              counterId: input.counterId,
              category: input.category.trim() || "General",
              price: Math.max(0, boundedNumber(input.price)),
              cost: Math.max(0, boundedNumber(input.cost)),
              lowStockThreshold: Math.max(0, boundedNumber(input.lowStockThreshold)),
              trackingModes: normalizedTrackingModes(input.trackingModes),
              unitLabel: input.unitLabel?.trim() || "pcs",
              shelfCode: input.shelfCode?.trim() || undefined,
              wholesalePrice: input.wholesalePrice,
              packLabel: input.packLabel?.trim() || undefined,
              packSize: input.packSize,
              packPrice: input.packPrice,
              packBarcode: input.packBarcode?.trim() || undefined,
              color: input.color || product.color
            };
            return updatedProduct;
          });

          if (!updatedProduct) {
            return {};
          }

          return {
            products,
            tenantInventory: {
              ...activeTenant.tenantInventory,
              [activeTenant.tenantId]: {
                products,
                inventoryMovements: state.inventoryMovements,
                salesLedger: state.salesLedger
              }
            }
          };
        });

        return updatedProduct;
      },
      setProductActive: (productId, isActive) => {
        let updatedProduct: Product | undefined;
        set((state) => {
          const activeTenant = currentTenantInventory(state);
          const products = state.products.map((product) => {
            if (product.id !== productId) return product;
            updatedProduct = { ...product, isActive };
            return updatedProduct;
          });
          if (!updatedProduct) return {};
          return {
            products,
            tenantInventory: {
              ...activeTenant.tenantInventory,
              [activeTenant.tenantId]: {
                products,
                inventoryMovements: state.inventoryMovements,
                salesLedger: state.salesLedger
              }
            }
          };
        });
        return updatedProduct;
      },
      adjustStock: (productId, quantityChange, reason, lotId) => {
        const amount = boundedNumber(quantityChange);
        const currentProduct = get().products.find((product) => product.id === productId);
        if (!amount || !currentProduct || (amount < 0 && currentProduct.stock + amount < 0)) {
          return undefined;
        }

        let movement: InventoryMovement | undefined;
        set((state) => {
          const activeTenant = currentTenantInventory(state);
          const products = state.products.map((product) => {
            if (product.id !== productId) {
              return product;
            }

            const nextStock = Math.max(0, product.stock + amount);
            movement = movementFor(
              product,
              nextStock - product.stock,
              nextStock,
              reason?.trim() || "Stock adjustment",
              activeTenant.tenantId,
              activeTenant.storeId,
              activeTenant.branchId,
              { movementType: "adjustment", lotId }
            );
            return {
              ...product,
              stock: nextStock,
              lots: lotId
                ? (product.lots ?? [])
                    .map((lot) => lot.id === lotId ? { ...lot, quantity: Math.max(0, lot.quantity + amount) } : lot)
                    .filter((lot) => lot.quantity > 0)
                : product.lots
            };
          });

          return {
            products,
            inventoryMovements: movement ? [movement, ...state.inventoryMovements] : state.inventoryMovements,
            tenantInventory: {
              ...activeTenant.tenantInventory,
              [activeTenant.tenantId]: {
                products,
                inventoryMovements: movement ? [movement, ...state.inventoryMovements] : state.inventoryMovements,
                salesLedger: state.salesLedger
              }
            }
          };
        });
        return movement;
      },
      receiveStock: (productId, quantity, unitCost, reason, reference, supplierId, supplierName, lot) => {
        const receivedQuantity = boundedNumber(quantity);
        const receivedUnitCost = boundedNumber(unitCost, -1);
        const currentProduct = get().products.find((product) => product.id === productId);
        if (!currentProduct || receivedQuantity <= 0 || receivedUnitCost < 0) {
          return undefined;
        }

        let movement: InventoryMovement | undefined;
        set((state) => {
          const activeTenant = currentTenantInventory(state);
          const products = state.products.map((product) => {
            if (product.id !== productId) {
              return product;
            }

            const nextStock = product.stock + receivedQuantity;
            const weightedUnitCost = nextStock > 0
              ? Math.round(((product.stock * product.cost + receivedQuantity * receivedUnitCost) / nextStock) * 100) / 100
              : receivedUnitCost;
            const newLot = lot?.expiryDate || lot?.batchNumber
              ? {
                  id: crypto.randomUUID(),
                  batchNumber: lot.batchNumber?.trim() || undefined,
                  expiryDate: lot.expiryDate || undefined,
                  quantity: receivedQuantity,
                  unitCost: receivedUnitCost,
                  supplierName,
                  receivedAt: new Date().toISOString()
                }
              : undefined;
            const updatedProduct = {
              ...product,
              stock: nextStock,
              cost: weightedUnitCost,
              lots: newLot ? [...(product.lots ?? []), newLot] : product.lots
            };
            movement = movementFor(
              updatedProduct,
              receivedQuantity,
              nextStock,
              reason?.trim() || "Stock received",
              activeTenant.tenantId,
              activeTenant.storeId,
              activeTenant.branchId,
              {
                movementType: "receive",
                unitCost: receivedUnitCost,
                reference,
                supplierId,
                supplierName,
                lotId: newLot?.id,
                batchNumber: newLot?.batchNumber,
                expiryDate: newLot?.expiryDate
              }
            );
            return updatedProduct;
          });

          return {
            products,
            inventoryMovements: movement ? [movement, ...state.inventoryMovements] : state.inventoryMovements,
            tenantInventory: {
              ...activeTenant.tenantInventory,
              [activeTenant.tenantId]: {
                products,
                inventoryMovements: movement ? [movement, ...state.inventoryMovements] : state.inventoryMovements,
                salesLedger: state.salesLedger
              }
            }
          };
        });
        return movement;
      },
      countStock: (productId, countedQuantity, reason) => {
        const product = get().products.find((candidate) => candidate.id === productId);
        const counted = boundedNumber(countedQuantity, -1);
        if (!product || counted < 0 || counted === product.stock) {
          return undefined;
        }
        return get().adjustStock(productId, counted - product.stock, reason?.trim() || "Stock count adjustment");
      },
      setProductsForActiveTenant: (products, visibility = "owner") =>
        set((state) => {
          const activeTenant = currentTenantInventory(state);
          const tenantProducts = withTenant(products, activeTenant.tenantId, activeTenant.storeId, activeTenant.branchId);

          if (visibility === "cashier") {
            const safeProducts = cashierSafeInventory({
              products: tenantProducts,
              inventoryMovements: [],
              salesLedger: []
            }).products;

            return {
              products: safeProducts,
              inventoryMovements: [],
              salesLedger: [],
              tenantInventory: cashierTenantInventory(activeTenant.tenantId, {
                products: safeProducts,
                inventoryMovements: [],
                salesLedger: []
              })
            };
          }

          return {
            products: tenantProducts,
            tenantInventory: {
              ...activeTenant.tenantInventory,
              [activeTenant.tenantId]: {
                products: tenantProducts,
                inventoryMovements: state.inventoryMovements,
                salesLedger: state.salesLedger
              }
            }
          };
        }),
      setActivityForActiveTenant: (activity) =>
        set((state) => {
          // Activity is only loaded from the owner catalog endpoint, never a cashier terminal endpoint.
          if (state.sessionRole === "client") {
            return {};
          }
          const activeTenant = currentTenantInventory(state);
          const syncedTransactionIds = new Set(
            activity.salesLedger.map((entry) => entry.transactionId).filter((transactionId): transactionId is string => Boolean(transactionId))
          );
          // Retain local receipts until their server-side local_id appears in the next activity refresh.
          const localUnsyncedSales = state.salesLedger.filter(
            (entry) => !entry.transactionId || !syncedTransactionIds.has(entry.transactionId)
          );
          const inventoryMovements = activity.inventoryMovements;
          const salesLedger = [...activity.salesLedger, ...localUnsyncedSales];
          const activityTruncated = activity.truncated ?? false;
          return {
            inventoryMovements,
            salesLedger,
            activityTruncated,
            tenantInventory: {
              ...activeTenant.tenantInventory,
              [activeTenant.tenantId]: {
                products: state.products,
                inventoryMovements,
                salesLedger,
                activityTruncated
              }
            }
          };
        }),
      addProductToCart: (product, requestedVariant) =>
        set((state) => {
          const variant = state.enabledModules.includes("variants") ? requestedVariant : undefined;
          const roundNumber = state.activeOrderId ? state.activeOrderRound : 1;
          const lineId = uniqueLineId(product, variant, roundNumber);
          const existing = state.cart.find((item) => item.lineId === lineId);
          const availableStock = variant?.stock ?? sellableQuantity(product, state.expiryOverrideProductIds.includes(product.id));
          const existingQuantity = state.cart
            .filter((item) => item.productId === product.id && item.variantId === variant?.id)
            .reduce((sum, item) => sum + lineBaseQuantity(item), 0);
          if (availableStock <= existingQuantity) {
            return {};
          }
          noteFrequentAdd(state.activeClientId, product.id);
          const summary = expirySummary(product, yangonBusinessDate(), product.expiryAlertDays ?? DEFAULT_EXPIRY_ALERT_DAYS);
          const firstLot = summary.fefoLot ?? fefoLots(product.lots)[0];
          if (existing) {
            return {
              cart: state.cart.map((item) =>
                item.lineId === lineId ? { ...item, quantity: item.quantity + 1 } : item
              )
            };
          }

          const newLine: CartItem = {
            lineId,
            productId: product.id,
            variantId: variant?.id,
            productName: product.name,
            sku: variant?.sku ?? product.sku,
            counterId: product.counterId,
            unitPrice: resolveUnitPrice({ product, variant, tier: state.priceTier }),
            unitCost: product.cost,
            quantity: 1,
            roundNumber,
            variantLabel: variant?.label,
            batchNumber: firstLot?.batchNumber,
            serialNumber: product.trackingModes.includes("serial") ? firstLot?.serialNumber : undefined,
            warrantyMonths: product.trackingModes.includes("warranty") ? firstLot?.warrantyMonths : undefined
          };

          return { cart: [...state.cart, newLine] };
        }),
      addPackToCart: (product) =>
        set((state) => {
          if (!hasPack(product) || product.isActive === false) return {};
          const roundNumber = state.activeOrderId ? state.activeOrderRound : 1;
          const lineId = `${product.id}:pack${roundNumber > 1 ? `:round:${roundNumber}` : ""}`;
          const existing = state.cart.find((item) => item.lineId === lineId);
          const usedBase = state.cart
            .filter((item) => item.productId === product.id)
            .reduce((sum, item) => sum + lineBaseQuantity(item), 0);
          if (usedBase + (product.packSize ?? 1) > sellableQuantity(product, state.expiryOverrideProductIds.includes(product.id))) {
            return {};
          }
          noteFrequentAdd(state.activeClientId, product.id);
          if (existing) {
            return { cart: state.cart.map((item) => item.lineId === lineId ? { ...item, quantity: item.quantity + 1 } : item) };
          }
          return {
            cart: [...state.cart, {
              lineId,
              productId: product.id,
              productName: product.name,
              sku: product.packBarcode ?? product.sku,
              counterId: product.counterId,
              unitPrice: product.packPrice ?? 0,
              unitCost: product.cost * (product.packSize ?? 1),
              quantity: 1,
              roundNumber,
              unitType: "pack" as const,
              packSize: product.packSize,
              packLabel: product.packLabel ?? "Pack",
              variantLabel: product.packLabel ?? "Pack"
            }]
          };
        }),
      setPriceTier: (tier) =>
        set((state) => ({ priceTier: tier, cart: repriceCart(state.cart, state.products, tier) })),
      addManualItem: (name, price, counterId) =>
        set((state) => ({
          cart: [
            ...state.cart,
            {
              lineId: `manual:${crypto.randomUUID()}`,
              productId: "manual",
              productName: name,
              sku: "MANUAL",
              counterId,
              unitPrice: price,
              quantity: 1,
              roundNumber: state.activeOrderId ? state.activeOrderRound : 1
            }
          ]
        })),
      addByScannedCode: (code) => {
        const state = get();
        const candidates = scannedCodeCandidates(code);
        if (!candidates.length) {
          return undefined;
        }
        const allowVariants = state.enabledModules.includes("variants");
        const product = state.products.find((item) => {
          if (item.isActive === false) return false;
          const variantMatch = allowVariants && item.variants?.some(
            (variant) => scannedCodeMatches(variant.barcode, candidates) || scannedCodeMatches(variant.sku, candidates)
          );
          return (
            scannedCodeMatches(item.barcode, candidates) ||
            scannedCodeMatches(item.qrCode, candidates) ||
            scannedCodeMatches(item.sku, candidates) ||
            scannedCodeMatches(item.packBarcode, candidates) ||
            variantMatch
          );
        });

        if (!product) {
          return undefined;
        }

        const variant = allowVariants
          ? product.variants?.find(
              (item) => scannedCodeMatches(item.barcode, candidates) || scannedCodeMatches(item.sku, candidates)
            )
          : undefined;
        if (!variant && hasPack(product) && scannedCodeMatches(product.packBarcode, candidates)) {
          state.addPackToCart(product);
          return product;
        }
        state.addProductToCart(product, variant);
        return product;
      },
      findByScannedCode: (code) => {
        const state = get();
        const candidates = scannedCodeCandidates(code);
        if (!candidates.length) return undefined;
        const allowVariants = state.enabledModules.includes("variants");
        return state.products.find((item) => {
          if (item.isActive === false) return false;
          const variantMatch = allowVariants && item.variants?.some(
            (variant) => scannedCodeMatches(variant.barcode, candidates) || scannedCodeMatches(variant.sku, candidates)
          );
          return (
            scannedCodeMatches(item.barcode, candidates) ||
            scannedCodeMatches(item.qrCode, candidates) ||
            scannedCodeMatches(item.sku, candidates) ||
            scannedCodeMatches(item.packBarcode, candidates) ||
            variantMatch
          );
        });
      },
      updateQuantity: (lineId, quantity) =>
        set((state) => ({
          cart: state.cart
            .map((item) => {
              if (item.lineId !== lineId) {
                return item;
              }

              const product = state.products.find((product) => product.id === item.productId);
              const variant = item.variantId
                ? product?.variants?.find((variant) => variant.id === item.variantId)
                : undefined;
              const availableStock = item.productId === "manual" ? quantity : item.unitType === "pack" && product ? Math.floor(sellableQuantity(product, state.expiryOverrideProductIds.includes(product.id)) / (item.packSize ?? 1)) : variant?.stock ?? (product ? sellableQuantity(product, state.expiryOverrideProductIds.includes(product.id)) : 0);
              return {
                ...item,
                quantity: roundQuantity(Math.min(Math.max(0, quantity), availableStock))
              };
            })
            .filter((item) => item.quantity > 0)
        })),
      removeLine: (lineId) => set((state) => ({ cart: state.cart.filter((item) => item.lineId !== lineId) })),
      setDiscount: (discount) =>
        set((state) => ({
          discount,
          // Raising the discount past what a manager approved voids the
          // approval; lowering it keeps the approval valid.
          discountApproval:
            state.discountApproval && discount <= state.discountApproval.maxDiscount
              ? state.discountApproval
              : null
        })),
      setTaxRate: (taxRate) => set({ taxRate: normalizedTaxRate(taxRate) }),
      canCompleteSale: (saleCart) => canFulfillCart(get().products, saleCart ?? get().cart, get().expiryOverrideProductIds),
      completeSale: (createdAt = new Date().toISOString(), saleCart, transactionId, saleDiscount = 0) => {
        const state = get();
        const isCashierSession = state.sessionRole === "client";
        const activeTenant = currentTenantInventory(state);
        const ownerInventory = activeTenant.tenantInventory[activeTenant.tenantId] ?? emptyTenantInventory();
        const ownerProductsById = new Map(ownerInventory.products.map((product) => [product.id, product]));
        const cartToComplete = saleCart ?? state.cart;

        if (!cartToComplete.length || !canFulfillCart(state.products, cartToComplete, state.expiryOverrideProductIds)) {
          return [];
        }

        const saleTransactionId = transactionId ?? crypto.randomUUID();
        const cartSubtotal = cartToComplete.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0);
        const boundedDiscount = Math.max(0, Math.min(boundedNumber(saleDiscount), cartSubtotal));
        let remainingDiscount = boundedDiscount;
        let remainingLineRevenue = cartSubtotal;
        const netRevenueByLineId = new Map<string, number>();

        for (const [index, line] of cartToComplete.entries()) {
          const lineRevenue = line.unitPrice * line.quantity;
          const isLastLine = index === cartToComplete.length - 1;
          const allocatedDiscount = isLastLine
            ? remainingDiscount
            : Math.min(
                lineRevenue,
                Math.round((remainingDiscount * lineRevenue * 100) / Math.max(remainingLineRevenue, 1)) / 100
              );
          netRevenueByLineId.set(line.lineId, Math.max(0, lineRevenue - allocatedDiscount));
          remainingDiscount = Math.max(0, remainingDiscount - allocatedDiscount);
          remainingLineRevenue = Math.max(0, remainingLineRevenue - lineRevenue);
        }

        const saleEntries: SalesLedgerEntry[] = [];
        const saleMovements: InventoryMovement[] = [];
        const updatedOwnerProducts = new Map<string, Product>();

        const products = state.products.map((product) => {
          const productLines = cartToComplete.filter((line) => line.productId === product.id);
          if (!productLines.length) {
            return product;
          }

          const ownerProduct = ownerProductsById.get(product.id) ?? product;
          let nextVisibleStock = product.stock;
          let nextOwnerStock = ownerProduct.stock;
          let visibleVariants = product.variants;
          let ownerVariants = ownerProduct.variants;

          for (const line of productLines) {
            const quantity = Math.max(0, lineBaseQuantity(line));
            const revenue = netRevenueByLineId.get(line.lineId) ?? line.unitPrice * quantity;
            // Cashier catalogs never retain cost data. Supabase derives the authoritative
            // cost and profit during sync from the store-owned product record.
            const unitCost = isCashierSession ? 0 : line.unitType === "pack" ? ownerProduct.cost : line.unitCost ?? ownerProduct.cost;
            const cost = unitCost * quantity;
            const grossProfit = isCashierSession ? 0 : revenue - cost;
            saleEntries.push({
              id: `sale-ledger-${crypto.randomUUID()}`,
              transactionId: saleTransactionId,
              tenantId: activeTenant.tenantId,
              storeId: activeTenant.storeId,
              branchId: activeTenant.branchId,
              productId: product.id,
              productName: line.variantLabel ? `${ownerProduct.name} (${line.variantLabel})` : ownerProduct.name,
              sku: line.sku,
              counterId: ownerProduct.counterId,
              quantity,
              revenue,
              cost,
              grossProfit,
              createdAt
            });

            nextVisibleStock = Math.max(0, nextVisibleStock - quantity);
            nextOwnerStock = Math.max(0, nextOwnerStock - quantity);
            if (line.variantId && visibleVariants) {
              visibleVariants = visibleVariants.map((variant) =>
                variant.id === line.variantId ? { ...variant, stock: Math.max(0, variant.stock - quantity) } : variant
              );
            }
            if (line.variantId && ownerVariants) {
              ownerVariants = ownerVariants.map((variant) =>
                variant.id === line.variantId ? { ...variant, stock: Math.max(0, variant.stock - quantity) } : variant
              );
            }

            if (!isCashierSession) {
              saleMovements.push({
                id: crypto.randomUUID(),
                tenantId: activeTenant.tenantId,
                storeId: activeTenant.storeId,
                branchId: activeTenant.branchId,
                productId: product.id,
                variantId: line.variantId,
                productName: ownerProduct.name,
                sku: line.sku,
                counterId: ownerProduct.counterId,
                movementType: "sale",
                quantityChange: -quantity,
                quantityAfter: nextOwnerStock,
                unitCost,
                reason: "POS sale",
                createdAt
              });
            }
          }

          const soldQuantity = productLines.reduce((sum, line) => sum + Math.max(0, lineBaseQuantity(line)), 0);
          updatedOwnerProducts.set(product.id, {
            ...ownerProduct,
            stock: nextOwnerStock,
            variants: ownerVariants,
            lots: depleteLotsFefo(ownerProduct, soldQuantity)
          });

          return {
            ...product,
            stock: nextVisibleStock,
            variants: visibleVariants,
            lots: depleteLotsFefo(product, soldQuantity)
          };
        });

        const ownerProducts = ownerInventory.products.map(
          (product) => updatedOwnerProducts.get(product.id) ?? product
        );
        for (const product of updatedOwnerProducts.values()) {
          if (!ownerInventory.products.some((item) => item.id === product.id)) {
            ownerProducts.push(product);
          }
        }

        const manualLines = cartToComplete.filter((line) => line.productId === "manual");
        for (const line of manualLines) {
          const revenue = netRevenueByLineId.get(line.lineId) ?? line.unitPrice * line.quantity;
          const cost = isCashierSession ? 0 : (line.unitCost ?? 0) * line.quantity;
          saleEntries.push({
            id: `sale-ledger-${crypto.randomUUID()}`,
            transactionId: saleTransactionId,
            tenantId: activeTenant.tenantId,
            storeId: activeTenant.storeId,
            branchId: activeTenant.branchId,
            productId: line.productId,
            productName: line.productName,
            sku: line.sku,
            counterId: line.counterId,
            quantity: line.quantity,
            revenue,
            cost,
            grossProfit: isCashierSession ? 0 : revenue - cost,
            createdAt
          });
        }

        const ownerInventoryMovements = [...saleMovements, ...ownerInventory.inventoryMovements];
        const ownerSalesLedger = [...saleEntries, ...ownerInventory.salesLedger];
        const visibleInventoryMovements = isCashierSession ? [] : ownerInventoryMovements;
        const visibleSalesLedger = isCashierSession ? [] : ownerSalesLedger;

        set(() => ({
          products,
          inventoryMovements: visibleInventoryMovements,
          salesLedger: visibleSalesLedger,
          tenantInventory: isCashierSession
            ? cashierTenantInventory(activeTenant.tenantId, {
                products,
                inventoryMovements: [],
                salesLedger: []
              })
            : {
                ...activeTenant.tenantInventory,
                [activeTenant.tenantId]: {
                  products: ownerProducts,
                  inventoryMovements: ownerInventoryMovements,
                  salesLedger: ownerSalesLedger
                }
              }
        }));

        return saleEntries;
      },
      clearCart: () => set({ cart: [], discount: 0, priceTier: "retail" as PriceTier, discountApproval: null, manualApproval: null, expiryOverrideProductIds: [], activeOrderId: "", activeOrderRound: 1 }),
      setCartFromOpenOrder: (order, items = order.items) => {
        const cart = items.map((item) => ({ ...item, roundNumber: item.roundNumber ?? 1 }));
        const latestRound = cart.reduce((latest, item) => Math.max(latest, item.roundNumber ?? 1), 1);
        set({ cart, discount: order.discount, discountApproval: null, manualApproval: null, priceTier: order.priceTier ?? "retail", activeOrderId: order.id, activeOrderRound: latestRound + 1 });
      }
    }),
    {
      name: "general-pos-store",
      version: 11,
      storage: createJSONStorage(() => coalescedStorage),
      migrate: (persistedState) => {
        const previous = persistedState as Partial<POSState>;
        const previousActiveClient = restorablePersistedClient(previous.clients ?? [], previous.activeClientId);
        if (!previousActiveClient) {
          return { ...previous, ...emptyPersistedSession(previous) };
        }
        const activeClient = cashierSafeClient(previousActiveClient);
        const branch = persistedBranchForClient(
          { branches: previous.branches ?? [], activeBranchId: previous.activeBranchId ?? "" },
          activeClient
        );
        const safeInventory = cashierSafeInventory({
          products: previous.products ?? [],
          inventoryMovements: [],
          salesLedger: []
        });

        return {
          ...previous,
          selectedPresetId: previous.selectedPresetId ?? defaultPreset.id,
          storeName: activeClient.businessName,
          cashierName: previous.cashierName ?? "Cashier 01",
          activeClientId: activeClient.id,
          clients: [activeClient],
          enabledModules: activeClient.modules,
          counters: activeClient.counters,
          branches: [branch],
          activeBranchId: branch.id,
          products: safeInventory.products,
          inventoryMovements: [],
          salesLedger: [],
          tenantInventory: cashierTenantInventory(tenantKeyForClient(activeClient), safeInventory),
          activeCounterId: "all",
          // U2: a restored cart is hidden until the same identity unlocks;
          // it is never sitting in the visible cart behind the lock screen.
          cart: [],
          lockedCart:
            restoredLockedCart(previous.lockedCart) ??
            snapshotLockedCart(restoredCart(previous.cart), previous.cartOwnerKey ?? "", "", 1),
          cartOwnerKey: "",
          discountApproval: null, manualApproval: null,
          activeOrderId: "",
          activeOrderRound: 1,
          discount: 0,
          // Cached checkout tax so an offline cashier-session restore sells
          // with the shop's real rate; online restore overwrites from server.
          taxRate: normalizedTaxRate(previous.taxRate ?? 0),
          forceOffline: previous.forceOffline ?? false,
          demoAdminPin: "",
          isUnlocked: false,
          sessionRole: "client"
        };
      },
      merge: (persistedState, currentState) => {
        const merged = {
          ...currentState,
          ...(persistedState as Partial<POSState>)
        } as POSState;
        const previousActiveClient = restorablePersistedClient(merged.clients, merged.activeClientId);
        if (!previousActiveClient) {
          return { ...merged, ...emptyPersistedSession(merged) };
        }
        const activeClient = cashierSafeClient(previousActiveClient);
        const branch = persistedBranchForClient(merged, activeClient);
        const safeInventory = cashierSafeInventory({
          products: merged.products ?? [],
          inventoryMovements: [],
          salesLedger: []
        });

        return {
          ...merged,
          storeName: activeClient.businessName,
          activeClientId: activeClient.id,
          clients: [activeClient],
          enabledModules: activeClient.modules,
          counters: activeClient.counters,
          branches: [branch],
          activeBranchId: branch.id,
          products: safeInventory.products,
          inventoryMovements: [],
          salesLedger: [],
          tenantInventory: cashierTenantInventory(tenantKeyForClient(activeClient), safeInventory),
          activeCounterId: "all",
          demoAdminPin: "",
          // Starts locked; LockScreen restores a valid unlocked cashier
          // session (or owner intent) without a PIN, else shows the PIN.
          isUnlocked: false,
          sessionRole: "client",
          cart: [],
          lockedCart:
            restoredLockedCart(merged.lockedCart) ??
            snapshotLockedCart(restoredCart(merged.cart), merged.cartOwnerKey ?? "", "", 1),
          cartOwnerKey: "",
          discountApproval: null, manualApproval: null,
          activeOrderId: "",
          activeOrderRound: 1,
          discount: 0,
          taxRate: normalizedTaxRate(merged.taxRate ?? 0)
        };
      },
      partialize: (state) => {
        const activeClient = state.clients.find((client) => client.id === state.activeClientId);
        const clientScopedState = (state.sessionRole === "client" || state.sessionRole === "shop_owner") && activeClient;
        const branch = branchForState(state, activeClient);
        const activeTenantInventory = cashierSafeInventory({
          products: state.products,
          inventoryMovements: state.inventoryMovements,
          salesLedger: state.salesLedger
        });

        return {
          selectedPresetId: clientScopedState ? state.selectedPresetId : defaultPreset.id,
          storeName: clientScopedState ? state.storeName : "NexaMint POS",
          cashierName: state.cashierName,
          activeClientId: clientScopedState ? state.activeClientId : "",
          clients: clientScopedState
            ? [cashierSafeClient(activeClient)]
            : [],
          enabledModules: clientScopedState ? state.enabledModules : defaultPreset.modules,
          counters: clientScopedState ? state.counters : defaultPreset.counters,
          branches: clientScopedState && branch ? [branch] : [],
          activeBranchId: clientScopedState ? branch?.id ?? "" : "",
          products: clientScopedState ? activeTenantInventory.products : [],
          inventoryMovements: clientScopedState ? activeTenantInventory.inventoryMovements : [],
          salesLedger: clientScopedState ? activeTenantInventory.salesLedger : [],
          // tenantInventory duplicates products/inventoryMovements/salesLedger
          // in the same snapshot; merge/migrate rebuild it from those fields,
          // so persisting it again only doubles the JSON written per set.
          tenantInventory: {},
          activeCounterId: "all",
          // The visible cart persists as a hidden lockedCart snapshot
          // (power-cut recovery + lock survival in one slot). Held-order
          // carts keep their order id so they restore as held, never as a
          // duplicate walk-in sale. Discount approval is never persisted.
          cart: [],
          lockedCart: clientScopedState
            ? (snapshotLockedCart(state.cart, state.cartOwnerKey, state.activeOrderId, state.activeOrderRound) ??
              state.lockedCart)
            : null,
          cartOwnerKey: clientScopedState ? state.cartOwnerKey : "",
          discountApproval: null, manualApproval: null,
          activeOrderId: "",
          activeOrderRound: 1,
          discount: 0,
          taxRate: clientScopedState ? normalizedTaxRate(state.taxRate) : 0,
          forceOffline: state.forceOffline
        };
      }
    }
  )
);
