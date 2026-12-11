import { SELLABLE_POS_MODULES, supportedModules } from "./capabilities";
import type { Counter, PosModule, ShopPreset } from "../types/pos";

const retailCounters: Counter[] = [
  { id: "food", name: "Food Counter", accent: "#16a34a" },
  { id: "medicine", name: "Medicine Counter", accent: "#0ea5e9" },
  { id: "clothing", name: "Clothing Counter", accent: "#d946ef" },
  { id: "accessories", name: "Accessories Counter", accent: "#f59e0b" },
  { id: "tools", name: "Tools Counter", accent: "#64748b" },
  { id: "cosmetics", name: "Cosmetics Counter", accent: "#ec4899" }
];

const coreModules = [
  "manual_sales",
  "camera_scan",
  "hardware_scan",
  "counters",
  "customers",
  "browser_print",
  "escpos_print",
  "reports",
  "expense_management",
  "profit_loss_reports",
  "open_orders",
  "business_calculator",
  "business_targets"
] as const satisfies readonly PosModule[];

export const shopPresets: ShopPreset[] = [
  {
    id: "general-retail",
    name: "General Retail",
    description: "Flexible setup for mixed local shops.",
    modules: [...coreModules],
    counters: retailCounters,
    trackingDefaults: ["simple"]
  },
  {
    id: "clothes",
    name: "Clothes Shop",
    description: "Barcode, counter, and simple-stock workflow for apparel shops.",
    modules: [...coreModules],
    counters: [
      { id: "menswear", name: "Menswear", accent: "#2563eb" },
      { id: "womenswear", name: "Womenswear", accent: "#db2777" },
      { id: "kidswear", name: "Kidswear", accent: "#f97316" },
      { id: "accessories", name: "Accessories", accent: "#f59e0b" }
    ],
    trackingDefaults: ["simple"]
  },
  {
    id: "mini-mart",
    name: "Mini Mart",
    description: "Fast barcode sales, counters, and low-stock alerts.",
    modules: [...coreModules],
    counters: [
      { id: "food", name: "Food", accent: "#16a34a" },
      { id: "drinks", name: "Drinks", accent: "#0ea5e9" },
      { id: "household", name: "Household", accent: "#64748b" },
      { id: "personal-care", name: "Personal Care", accent: "#ec4899" }
    ],
    trackingDefaults: ["simple"]
  },
  {
    id: "car-accessories",
    name: "Car Accessories",
    description: "Part-number, barcode, counter, and simple-stock setup.",
    modules: [...coreModules],
    counters: [
      { id: "parts", name: "Parts", accent: "#f59e0b" },
      { id: "oil", name: "Oil & Fluids", accent: "#0f766e" },
      { id: "electronics", name: "Electronics", accent: "#7c3aed" },
      { id: "tools", name: "Tools", accent: "#64748b" }
    ],
    trackingDefaults: ["simple"]
  },
  {
    id: "pharmacy",
    name: "Pharmacy / Medicine",
    description: "Medicine counters, barcode sales, and audit-friendly stock.",
    modules: [...coreModules],
    counters: [
      { id: "medicine", name: "Medicine", accent: "#0ea5e9" },
      { id: "supplements", name: "Supplements", accent: "#22c55e" },
      { id: "baby-care", name: "Baby Care", accent: "#f97316" },
      { id: "devices", name: "Devices", accent: "#64748b" }
    ],
    trackingDefaults: ["simple"]
  },
  {
    id: "cosmetics",
    name: "Cosmetics",
    description: "Counters, barcode sales, and inventory controls for cosmetics.",
    modules: [...coreModules],
    counters: [
      { id: "skincare", name: "Skincare", accent: "#ec4899" },
      { id: "makeup", name: "Makeup", accent: "#d946ef" },
      { id: "haircare", name: "Haircare", accent: "#0ea5e9" }
    ],
    trackingDefaults: ["simple"]
  },
  {
    id: "electronics",
    name: "Electronics",
    description: "Barcode, counter, and simple-stock controls for electronics.",
    modules: [...coreModules],
    counters: [
      { id: "phones", name: "Phones", accent: "#2563eb" },
      { id: "accessories", name: "Accessories", accent: "#f59e0b" },
      { id: "repairs", name: "Repairs", accent: "#64748b" }
    ],
    trackingDefaults: ["simple"]
  },
  {
    id: "grocery",
    name: "Grocery",
    description: "Fast barcode sales and simple stock controls for everyday grocery items.",
    modules: [...coreModules],
    counters: [
      { id: "produce", name: "Produce", accent: "#16a34a" },
      { id: "pantry", name: "Pantry", accent: "#f59e0b" },
      { id: "frozen", name: "Frozen", accent: "#0ea5e9" },
      { id: "household", name: "Household", accent: "#64748b" }
    ],
    trackingDefaults: ["simple"]
  },
  {
    id: "bookstore",
    name: "Bookstore",
    description: "A catalog and counter layout for books, stationery, and gifts.",
    modules: [...coreModules],
    counters: [
      { id: "books", name: "Books", accent: "#2563eb" },
      { id: "stationery", name: "Stationery", accent: "#d946ef" },
      { id: "gifts", name: "Gifts", accent: "#f59e0b" }
    ],
    trackingDefaults: ["simple"]
  },
  {
    id: "hardware-tools",
    name: "Hardware / Tools",
    description: "Barcode, counter, and simple-stock setup for hardware and tool shops.",
    modules: [...coreModules],
    counters: [
      { id: "tools", name: "Tools", accent: "#64748b" },
      { id: "electrical", name: "Electrical", accent: "#f59e0b" },
      { id: "plumbing", name: "Plumbing", accent: "#0ea5e9" },
      { id: "paint", name: "Paint", accent: "#d946ef" }
    ],
    trackingDefaults: ["simple"]
  },
  {
    id: "custom",
    name: "Custom Shop",
    description: "Start with the verified core package and customize it later.",
    modules: [...SELLABLE_POS_MODULES],
    counters: retailCounters,
    trackingDefaults: ["simple"]
  }
];

export const defaultPreset = shopPresets[0];

/** Used at trust boundaries where stored legacy presets may contain planned modules. */
export function supportedPresetModules(preset: ShopPreset) {
  return supportedModules(preset.modules);
}
