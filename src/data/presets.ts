import { POS_MODULES, type Counter, type ShopPreset } from "../types/pos";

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
  "companion_scanner",
  "counters",
  "browser_print",
  "escpos_print",
  "reports"
] as const;

export const shopPresets: ShopPreset[] = [
  {
    id: "general-retail",
    name: "General Retail",
    description: "Flexible setup for mixed local shops.",
    modules: [...coreModules, "variants", "batch_expiry", "serial_warranty"],
    counters: retailCounters,
    trackingDefaults: ["simple", "variant", "batch", "expiry", "serial", "warranty"]
  },
  {
    id: "clothes",
    name: "Clothes Shop",
    description: "Size, color, barcode, and counter-led apparel workflow.",
    modules: [...coreModules, "variants", "promotions", "loyalty"],
    counters: [
      { id: "menswear", name: "Menswear", accent: "#2563eb" },
      { id: "womenswear", name: "Womenswear", accent: "#db2777" },
      { id: "kidswear", name: "Kidswear", accent: "#f97316" },
      { id: "accessories", name: "Accessories", accent: "#f59e0b" }
    ],
    trackingDefaults: ["simple", "variant"]
  },
  {
    id: "mini-mart",
    name: "Mini Mart",
    description: "Fast barcode sales with batch, expiry, and stock alerts.",
    modules: [...coreModules, "batch_expiry", "promotions", "suppliers", "loyalty"],
    counters: [
      { id: "food", name: "Food", accent: "#16a34a" },
      { id: "drinks", name: "Drinks", accent: "#0ea5e9" },
      { id: "household", name: "Household", accent: "#64748b" },
      { id: "personal-care", name: "Personal Care", accent: "#ec4899" }
    ],
    trackingDefaults: ["simple", "batch", "expiry"]
  },
  {
    id: "car-accessories",
    name: "Car Accessories",
    description: "Serial, warranty, model, and part-number friendly setup.",
    modules: [...coreModules, "serial_warranty", "suppliers", "multi_branch"],
    counters: [
      { id: "parts", name: "Parts", accent: "#f59e0b" },
      { id: "oil", name: "Oil & Fluids", accent: "#0f766e" },
      { id: "electronics", name: "Electronics", accent: "#7c3aed" },
      { id: "tools", name: "Tools", accent: "#64748b" }
    ],
    trackingDefaults: ["simple", "serial", "warranty"]
  },
  {
    id: "pharmacy",
    name: "Pharmacy / Medicine",
    description: "Batch, expiry, medicine counters, and audit-friendly stock.",
    modules: [...coreModules, "batch_expiry", "suppliers", "reports"],
    counters: [
      { id: "medicine", name: "Medicine", accent: "#0ea5e9" },
      { id: "supplements", name: "Supplements", accent: "#22c55e" },
      { id: "baby-care", name: "Baby Care", accent: "#f97316" },
      { id: "devices", name: "Devices", accent: "#64748b" }
    ],
    trackingDefaults: ["simple", "batch", "expiry"]
  },
  {
    id: "cosmetics",
    name: "Cosmetics",
    description: "Expiry, batches, counters, and loyalty-focused sales.",
    modules: [...coreModules, "batch_expiry", "loyalty", "promotions"],
    counters: [
      { id: "skincare", name: "Skincare", accent: "#ec4899" },
      { id: "makeup", name: "Makeup", accent: "#d946ef" },
      { id: "haircare", name: "Haircare", accent: "#0ea5e9" }
    ],
    trackingDefaults: ["simple", "batch", "expiry"]
  },
  {
    id: "electronics",
    name: "Electronics",
    description: "Serial numbers, warranties, accessories, and returns.",
    modules: [...coreModules, "serial_warranty", "suppliers", "multi_branch"],
    counters: [
      { id: "phones", name: "Phones", accent: "#2563eb" },
      { id: "accessories", name: "Accessories", accent: "#f59e0b" },
      { id: "repairs", name: "Repairs", accent: "#64748b" }
    ],
    trackingDefaults: ["simple", "serial", "warranty"]
  },
  {
    id: "custom",
    name: "Custom Shop",
    description: "Start with all modules available and tune later.",
    modules: [...POS_MODULES],
    counters: retailCounters,
    trackingDefaults: ["simple", "variant", "batch", "expiry", "serial", "warranty"]
  }
];

export const defaultPreset = shopPresets[0];
