export const POS_MODULES = [
  "manual_sales",
  "camera_scan",
  "hardware_scan",
  "companion_scanner",
  "variants",
  "batch_expiry",
  "serial_warranty",
  "counters",
  "loyalty",
  "suppliers",
  "promotions",
  "reports",
  "multi_branch",
  "browser_print",
  "escpos_print"
] as const;

export type PosModule = (typeof POS_MODULES)[number];

export type TrackingMode =
  | "simple"
  | "variant"
  | "batch"
  | "expiry"
  | "serial"
  | "warranty";

export type PaymentMethod = "cash" | "kbzpay" | "wavepay" | "bank_transfer" | "split";

export interface Counter {
  id: string;
  name: string;
  accent: string;
}

export interface ProductVariant {
  id: string;
  label: string;
  sku: string;
  barcode?: string;
  priceDelta: number;
  stock: number;
}

export interface StockLot {
  id: string;
  batchNumber?: string;
  expiryDate?: string;
  serialNumber?: string;
  warrantyMonths?: number;
  quantity: number;
}

export interface Product {
  id: string;
  tenantId?: string;
  storeId?: string;
  /** The branch whose available stock is represented by this catalog row. */
  branchId?: string;
  name: string;
  nameMm?: string;
  sku: string;
  barcode?: string;
  qrCode?: string;
  counterId: string;
  category: string;
  price: number;
  cost: number;
  stock: number;
  lowStockThreshold: number;
  trackingModes: TrackingMode[];
  variants?: ProductVariant[];
  lots?: StockLot[];
  color: string;
}

export interface CreateProductInput {
  name: string;
  sku: string;
  barcode?: string;
  qrCode?: string;
  counterId: string;
  category: string;
  price: number;
  cost: number;
  stock: number;
  lowStockThreshold: number;
  trackingModes: TrackingMode[];
  color?: string;
}

/** Product edits deliberately exclude stock so every quantity change remains auditable. */
export type UpdateProductInput = Omit<CreateProductInput, "stock">;

export type InventoryMovementType = "receive" | "adjustment" | "sale" | "return" | "transfer";

export interface InventoryMovement {
  id: string;
  tenantId?: string;
  storeId?: string;
  branchId?: string;
  productId: string;
  variantId?: string;
  productName: string;
  sku: string;
  counterId: string;
  movementType: InventoryMovementType;
  quantityChange: number;
  quantityAfter: number;
  unitCost: number;
  reason?: string;
  /** Supplier invoice, delivery note, or other human reference for a stock receipt. */
  reference?: string;
  createdAt: string;
}

export interface SalesLedgerEntry {
  id: string;
  /** The local receipt ID keeps report rows together even when timestamps match. */
  transactionId?: string;
  tenantId?: string;
  storeId?: string;
  branchId?: string;
  productId: string;
  productName: string;
  sku: string;
  counterId: string;
  quantity: number;
  revenue: number;
  cost: number;
  grossProfit: number;
  createdAt: string;
}

export interface CartItem {
  lineId: string;
  productId: string;
  variantId?: string;
  productName: string;
  sku: string;
  counterId: string;
  unitPrice: number;
  unitCost?: number;
  quantity: number;
  variantLabel?: string;
  batchNumber?: string;
  serialNumber?: string;
  warrantyMonths?: number;
}

export interface CartTotals {
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
}

export interface ShopPreset {
  id: string;
  name: string;
  description: string;
  modules: PosModule[];
  counters: Counter[];
  trackingDefaults: TrackingMode[];
}

export type SessionRole = "super_admin" | "shop_owner" | "client";

/** A PIN-backed terminal identity. It is not a browser credential. */
export type CashierRole = "manager" | "cashier";

/**
 * A physical selling location within one shop. Products belong to the shop;
 * their stock, sales, shifts, terminals, and staff access belong to a branch.
 */
export interface Branch {
  id: string;
  storeId: string;
  name: string;
  code?: string;
  address?: string;
  phone?: string;
  isActive: boolean;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CashierProfile {
  id: string;
  storeId: string;
  name: string;
  role: CashierRole;
  isActive: boolean;
  /** Branches where this PIN is permitted to operate a registered terminal. */
  branchIds: string[];
  branchNames: string[];
  lastUsedAt?: string;
  createdAt: string;
}

/** Server-side metadata for a device allowed to open a cashier terminal. */
export interface CashierTerminalDevice {
  id: string;
  storeId: string;
  label: string;
  branchId?: string;
  branchName?: string;
  isActive: boolean;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export interface CashShift {
  id: string;
  storeId: string;
  cashierMemberId: string;
  cashierName: string;
  branchId?: string;
  branchName?: string;
  openedAt: string;
  openingFloat: number;
  status: "open" | "closed";
  expectedCash?: number;
  countedCash?: number;
  variance?: number;
  note?: string;
  closedAt?: string;
}

export interface ClientAccount {
  id: string;
  storeId?: string;
  authUserId?: string;
  businessName: string;
  ownerName: string;
  ownerEmail: string;
  plan: "starter" | "growth" | "pro" | "enterprise";
  presetId: string;
  modules: PosModule[];
  counters: Counter[];
  monthlyPrice: number;
  setupFee: number;
  trialEndsAt: string;
  isActive: boolean;
  cashierPin: string;
  provisionStatus?: "local" | "pending" | "provisioned" | "failed";
  provisionError?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateClientInput {
  businessName: string;
  ownerName: string;
  ownerEmail: string;
  plan: ClientAccount["plan"];
  presetId: string;
  modules: PosModule[];
  monthlyPrice: number;
  setupFee: number;
  trialDays: number;
  cashierPin: string;
  ownerPassword?: string;
  notes?: string;
}

export interface PaymentRecord {
  method: PaymentMethod;
  amount: number;
  reference?: string;
  receivedAmount?: number;
  changeAmount?: number;
}

export interface POSTransaction {
  localId: string;
  storeId: string;
  storeName: string;
  transactionNumber: string;
  cashierName: string;
  /** Bound to the terminal branch before the transaction enters the offline queue. */
  branchId?: string;
  branchName?: string;
  /** Set by the terminal, then verified against the store's shift on sync. */
  cashierMemberId?: string;
  cashShiftId?: string;
  createdAt: string;
  items: CartItem[];
  totals: CartTotals;
  payments: PaymentRecord[];
  syncStatus: "queued" | "syncing" | "synced" | "failed";
  serverId?: string;
}

export interface PrinterSettings {
  printerType: "browser" | "escpos_serial";
  paperWidth: "58mm" | "80mm";
  receiptFooter: string;
}
