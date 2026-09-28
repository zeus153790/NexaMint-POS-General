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
  suppliers: "Supplier purchasing",
  promotions: "Promotions",
  reports: "Reports and CSV export",
  multi_branch: "Multi-branch",
  browser_print: "Browser receipt print",
  escpos_print: "ESC/POS thermal print"
};
