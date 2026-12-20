import type { PosModule } from "../types/pos";

export const moduleNames: Record<PosModule, string> = {
  manual_sales: "Manual sales",
  camera_scan: "Camera barcode scan",
  hardware_scan: "USB / Bluetooth scanner",
  companion_scanner: "Companion phone scanner",
  variants: "Size, colour, and model variants",
  batch_expiry: "Batch and expiry tracking",
  serial_warranty: "Serial and warranty tracking",
  counters: "Counters / departments",
  loyalty: "Customer loyalty",
  customers: "Customer directory",
  suppliers: "Supplier purchasing",
  promotions: "Promotions",
  reports: "Reports and CSV export",
  multi_branch: "Multi-branch",
  browser_print: "Browser receipt print",
  escpos_print: "ESC/POS thermal print",
  expense_management: "Expense management",
  profit_loss_reports: "Profit & Loss",
  open_orders: "Open orders",
  business_calculator: "Business calculator",
  business_targets: "Business targets",
  khaata: "Khaata customer credit",
  wholesale: "Wholesale & pack pricing"
};
