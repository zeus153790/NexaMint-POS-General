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
  "customers",
  "suppliers",
  "promotions",
  "reports",
  "multi_branch",
  "browser_print",
  "escpos_print",
  "expense_management",
  "profit_loss_reports",
  "open_orders",
  "business_calculator",
  "business_targets",
  "khaata",
  "wholesale"
] as const;

export type PosModule = (typeof POS_MODULES)[number];

export type TrackingMode =
  | "simple"
  | "variant"
  | "batch"
  | "expiry"
  | "serial"
  | "warranty";

export type PaymentMethod =
  | "cash"
  | "mmqr"
  | "kbzpay"
  | "wavepay"
  | "aya_pay"
  | "cb_pay"
  | "bank_transfer"
  | "credit"
  | "split";

export type DigitalPaymentMethod = Exclude<PaymentMethod, "cash" | "split" | "credit">;

export type OperatingExpensePaymentMethod = "cash" | DigitalPaymentMethod | "external";

export type OperatingExpenseCategory =
  | "rent"
  | "staff"
  | "utilities"
  | "transport"
  | "supplies"
  | "marketing"
  | "repairs"
  | "tax_fees"
  | "other";

export interface Supplier {
  id: string;
  storeId: string;
  name: string;
  contactName?: string;
  phone?: string;
  address?: string;
  note?: string;
  isActive: boolean;
  /** Supplier payable balance owed (U4a); absent pre-migration. */
  payableBalance?: number;
  createdAt: string;
  updatedAt: string;
}

export interface Customer {
  id: string;
  storeId: string;
  name: string;
  phone?: string;
  email?: string;
  address?: string;
  note?: string;
  isActive: boolean;
  transactionCount?: number;
  totalSpent?: number;
  /** Khaata (U4a): present after the U4a migration; absent before it. */
  creditEnabled?: boolean;
  creditLimit?: number;
  creditBalance?: number;
  priceTier?: "retail" | "wholesale";
  lastPurchaseAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** Safe customer fields a cashier terminal may use to label a receipt. */
export interface TerminalCustomer {
  id: string;
  name: string;
  phone?: string;
  /** Khaata (U4a): absent pre-migration, which hides the credit tender. */
  creditEnabled?: boolean;
  creditLimit?: number;
  creditBalance?: number;
  priceTier?: "retail" | "wholesale";
}

export interface CustomerPurchase {
  id: string;
  transactionNumber: string;
  branchName?: string;
  total: number;
  status: string;
  transactionType: "sale" | "return";
  paymentMethod?: string;
  createdAt: string;
}

export interface StorePaymentAccount {
  id: string;
  storeId: string;
  branchId?: string;
  branchName?: string;
  method: DigitalPaymentMethod;
  label: string;
  accountReference?: string;
  qrPayload?: string;
  isDefault: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WalletReconciliation {
  paymentAccountId: string;
  label: string;
  method: DigitalPaymentMethod;
  expectedAmount: number;
  actualAmount?: number;
  variance?: number;
  note?: string;
  reconciledAt?: string;
}

export interface OperatingExpense {
  id: string;
  storeId: string;
  branchId: string;
  branchName?: string;
  expenseDate: string;
  category: OperatingExpenseCategory;
  description: string;
  amount: number;
  paymentMethod: OperatingExpensePaymentMethod;
  paymentAccountId?: string;
  paymentAccountLabel?: string;
  /** Present only when a manager recorded cash physically leaving an open drawer. */
  cashShiftId?: string;
  reference?: string;
  note?: string;
  status: "active" | "voided";
  createdAt: string;
  recordedBy?: string;
  recordedByMemberId?: string;
  voidedAt?: string;
  voidedByMemberId?: string;
  voidReason?: string;
}

export type FinancialCategoryType = "operating_expense" | "other_income" | "other_expense";
export type FinancialExpenseStatus = "unpaid" | "partially_paid" | "paid" | "voided";
export type RecurrenceFrequency = "weekly" | "monthly" | "quarterly" | "yearly";

export interface FinancialExpenseCategory {
  id: string;
  storeId: string;
  name: string;
  description?: string;
  categoryType: FinancialCategoryType;
  isSystem: boolean;
  isActive: boolean;
}

export interface FinancialExpensePayment {
  id: string;
  amount: number;
  paymentMethod: OperatingExpensePaymentMethod;
  paymentAccountId?: string;
  paymentAccountLabel?: string;
  paidAt: string;
  referenceNumber?: string;
  notes?: string;
  status: "active" | "voided";
}

export interface FinancialExpense {
  id: string;
  storeId: string;
  branchId?: string;
  branchName?: string;
  categoryId: string;
  categoryName: string;
  categoryType: FinancialCategoryType;
  title: string;
  description?: string;
  amount: number;
  currency: string;
  incurredOn: string;
  accountingPeriod: string;
  dueDate?: string;
  paymentStatus: FinancialExpenseStatus;
  recipient?: string;
  referenceNumber?: string;
  notes?: string;
  paidAmount: number;
  outstandingAmount: number;
  payments: FinancialExpensePayment[];
  createdAt: string;
  updatedAt: string;
}

export interface RecurringExpenseTemplate {
  id: string;
  storeId: string;
  branchId?: string;
  branchName?: string;
  categoryId: string;
  categoryName: string;
  title: string;
  amount: number;
  currency: string;
  frequency: RecurrenceFrequency;
  startDate: string;
  endDate?: string;
  nextGenerationDate: string;
  isActive: boolean;
}

export interface FinancialProfitLoss {
  currency: string;
  startDate: string;
  endDate: string;
  branchId?: string;
  netSalesRevenue: number;
  costOfGoodsSold: number;
  grossProfit: number;
  grossMargin: number;
  operatingExpenses: number;
  operatingProfit: number;
  otherIncome: number;
  otherExpenses: number;
  netProfitBeforeTax: number;
  netProfitMargin: number;
  outstandingExpenses: number;
  actualCashPayments: number;
  unallocatedBusinessWideExpenses: number;
  legacyOperatingExpenses: number;
  transactionCount: number;
  generatedAt: string;
}

export type OpenOrderStatus = "open" | "held" | "preparing" | "ready" | "completed" | "cancelled";

export interface OpenOrder {
  id: string;
  localId: string;
  serverId?: string;
  storeId: string;
  branchId: string;
  branchName?: string;
  orderNumber: string;
  customerName?: string;
  tableReference?: string;
  customerReference?: string;
  assignedToMemberId?: string;
  /** Customer the order was rung for (override/khaata pricing, Batch B F5). */
  customerId?: string;
  /** Price tier the order was rung under (Batch B F5). */
  priceTier?: "retail" | "wholesale";
  /** Live resume claim by another terminal (Batch B F10). */
  claimedByName?: string;
  claimExpiresAt?: string;
  status: OpenOrderStatus;
  checkoutLocalId?: string;
  version: number;
  notes?: string;
  items: CartItem[];
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  createdAt: string;
  updatedAt: string;
  syncStatus: "local" | "synced" | "failed";
  syncError?: string;
  cancelledAt?: string;
  cancelledByName?: string;
  cancellationReason?: string;
}

export interface BusinessCalculation {
  id: string;
  storeId: string;
  calculationType: string;
  calculationName: string;
  inputs: Record<string, number | string | boolean | null>;
  results: Record<string, number | string | boolean | null>;
  currency: string;
  notes?: string;
  createdAt: string;
}

export type BusinessTargetType =
  | "daily_sales"
  | "weekly_sales"
  | "monthly_revenue"
  | "monthly_gross_profit"
  | "monthly_net_profit";

export interface BusinessTarget {
  id: string;
  storeId: string;
  branchId?: string;
  branchName?: string;
  targetType: BusinessTargetType;
  targetAmount: number;
  currency: string;
  periodStart: string;
  periodEnd: string;
  achievedAmount?: number;
  progressPercent?: number;
  createdAt: string;
  updatedAt: string;
}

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
  /** Absolute variant price (U4b); when set it wins over price + priceDelta. */
  price?: number;
  wholesalePrice?: number;
  stock: number;
  isActive?: boolean;
}

export interface StockLot {
  id: string;
  batchNumber?: string;
  /** YYYY-MM-DD expiry of this received lot (U3). */
  expiryDate?: string;
  serialNumber?: string;
  warrantyMonths?: number;
  quantity: number;
  branchId?: string;
  /** Unit cost paid for this lot, when known. */
  unitCost?: number;
  supplierName?: string;
  receivedAt?: string;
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
  /** Display unit. Quantity accounting remains in this product's base unit. */
  unitLabel?: string;
  /** Optional shelf/bin reference to speed up stock counts and replenishment. */
  shelfCode?: string;
  variants?: ProductVariant[];
  /** Wholesale tier price (U4b); absent pre-migration / not set. */
  wholesalePrice?: number;
  /** Pack/carton selling unit (U4b): 1 pack = packSize base units. */
  packLabel?: string;
  packSize?: number;
  packPrice?: number;
  packBarcode?: string;
  /** Received lots with stock (FEFO overlay on branch stock, U3). */
  lots?: StockLot[];
  /**
   * Expiry date entered for the opening stock at creation (YYYY-MM-DD).
   * Kept on the queued create payload so sync can receive the opening
   * quantity as a dated lot; the catalog lot list is the display truth.
   */
  openingExpiryDate?: string;
  /** Shop-wide near-expiry alert window in days (U3, default 30). */
  expiryAlertDays?: number;
  /** Shop policy for expired-only stock at sale (U3). */
  expiredSalePolicy?: "block" | "manager_override";
  color: string;
  /** False = retired/archived: hidden from sell grid/search, history kept. */
  isActive?: boolean;
}

export interface CreateProductInput {
  /** Optional client-generated id (quick-add creates server-first). */
  id?: string;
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
  unitLabel?: string;
  shelfCode?: string;
  color?: string;
  wholesalePrice?: number;
  packLabel?: string;
  packSize?: number;
  packPrice?: number;
  packBarcode?: string;
  /** Expiry date for the opening stock lot (YYYY-MM-DD, optional). */
  openingExpiryDate?: string;
}

/** Product edits deliberately exclude stock so every quantity change remains auditable. */
export type UpdateProductInput = Omit<CreateProductInput, "stock" | "openingExpiryDate">;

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
  supplierId?: string;
  supplierName?: string;
  /** Lot captured on this receipt / written off (U3). */
  lotId?: string;
  batchNumber?: string;
  expiryDate?: string;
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
  /** Pack/carton line (U4b): quantity counts packs, stock moves packSize each. */
  unitType?: "base" | "pack";
  packSize?: number;
  packLabel?: string;
  batchNumber?: string;
  serialNumber?: string;
  warrantyMonths?: number;
  roundNumber?: number;
}

export interface CartTotals {
  subtotal: number;
  discount: number;
  tax: number;
  /**
   * Whole-kyat rounding adjustment in [-0.5, 0.5]:
   * total = subtotal - discount + tax + roundingAdjustment, and total is
   * always a whole number of kyat (nearest kyat, half up). Kept explicit
   * instead of being folded into discount/tax so the manager-discount gate
   * and server tax recomputation are not distorted. Legacy queued sales
   * created before this field existed may not carry it at runtime.
   */
  roundingAdjustment: number;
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
  /** S4: present after the scale/safety migration; absent before it. */
  failedPinAttempts?: number;
  pinLockedUntil?: string;
}

export interface CashShift {
  id: string;
  storeId: string;
  cashierMemberId: string;
  cashierName: string;
  terminalLabel?: string;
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
  /** Super-admin billing (U4b); absent pre-migration. */
  subscriptionStatus?: "trial" | "active" | "grace" | "past_due" | "suspended" | "cancelled";
  currentPeriodEnd?: string;
  graceDays?: number;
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
  paymentAccountId?: string;
  paymentAccountLabel?: string;
  receivedAmount?: number;
  changeAmount?: number;
}

export interface POSTransaction {
  localId: string;
  storeId: string;
  storeName: string;
  transactionNumber: string;
  cashierName: string;
  customerId?: string;
  customerName?: string;
  customerPhone?: string;
  openOrderId?: string;
  /** Bound to the terminal branch before the transaction enters the offline queue. */
  branchId?: string;
  branchName?: string;
  /** Receipt header snapshot at sale time (branch address/phone when known). */
  branchAddress?: string;
  branchPhone?: string;
  /** Product ids a manager explicitly approved selling past expiry (U3). */
  expiryOverrideProductIds?: string[];
  /** Price tier the sale was rung at (U4b); server re-validates wholesale. */
  priceTier?: "retail" | "wholesale";
  /** Manager discount approval token (U2); consumed server-side on sync. */
  discountApprovalToken?: string;
  discountApprovedBy?: string;
  /** Manager manual-item approval token (Batch C); consumed on sync. */
  manualApprovalToken?: string;
  manualApprovedBy?: string;
  /** Who rung the sale: cashier terminal (default) or shop owner. */
  sellerRole?: "cashier" | "owner";
  /** Set by the terminal, then verified against the store's shift on sync. */
  cashierMemberId?: string;
  cashShiftId?: string;
  createdAt: string;
  items: CartItem[];
  totals: CartTotals;
  payments: PaymentRecord[];
  syncStatus: "queued" | "syncing" | "synced" | "failed" | "dead_letter";
  syncError?: string;
  serverId?: string;
}

export interface PrinterSettings {
  printerType: "browser" | "escpos_serial";
  paperWidth: "58mm" | "80mm";
  receiptFooter: string;
  /** Receipt header text lines, device-local like the footer (U2). */
  logoText?: string;
  shopAddress?: string;
  shopPhone?: string;
}
