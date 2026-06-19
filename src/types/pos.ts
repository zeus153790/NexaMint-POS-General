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

export type InventoryMovementType = "receive" | "adjustment" | "sale" | "return";

export interface InventoryMovement {
  id: string;
  tenantId?: string;
  storeId?: string;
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
  createdAt: string;
}

export interface SalesLedgerEntry {
  id: string;
  tenantId?: string;
  storeId?: string;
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

export type SessionRole = "super_admin" | "client";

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
}

export interface POSTransaction {
  localId: string;
  storeId: string;
  storeName: string;
  transactionNumber: string;
  cashierName: string;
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
