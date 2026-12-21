import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";
import { brandIconsPlugin } from "./scripts/generate-icons.mjs";

export default defineConfig({
  build: {
    rollupOptions: {
      output: {
        // Name the html5-qrcode chunk so the PWA precache can exclude it.
        manualChunks: (id: string) =>
          id.includes("html5-qrcode") ? "scanner-lib" : undefined
      }
    }
  },
  plugins: [
    react(),
    // Generates favicon.ico, apple-touch-icon.png, icon-192/512.png and
    // icon-maskable-512.png into dist (binary icons are never committed).
    brandIconsPlugin(),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["favicon.svg", "favicon.ico", "apple-touch-icon.png"],
      manifest: {
        name: "NexaMint POS",
        short_name: "NexaMint POS",
        description: "Offline-ready modular POS for Myanmar retail shops.",
        theme_color: "#0f766e",
        background_color: "#f8fafc",
        display: "standalone",
        orientation: "any",
        icons: [
          {
            src: "/icon-192.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "any"
          },
          {
            src: "/icon-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "any"
          },
          {
            src: "/icon-maskable-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable"
          },
          {
            src: "/pwa-512.svg",
            sizes: "512x512",
            type: "image/svg+xml",
            purpose: "any"
          }
        ]
      },
      workbox: {
        navigateFallback: "/index.html",
        globPatterns: ["**/*.{js,css,html,svg,png,ico}"],
        // U1 precache trim: first install over Myanmar mobile data must not
        // download the ~360KB camera scanner or owner-only panels. Those
        // chunks runtime-cache on first online use instead (below), so
        // they still work offline afterwards. Cashier core (index,
        // PaymentModal, OpenOrdersPanel, ReturnsPanel, QuickCalculator)
        // stays precached.
        globIgnores: [
          "**/assets/ScannerModal-*.js",
          "**/assets/scanner-lib-*.js",
          "**/assets/OwnerAdminPanel-*.js",
          "**/assets/ProductManager-*.js",
          "**/assets/InventoryDashboard-*.js",
          "**/assets/ReportsDashboard-*.js",
          "**/assets/FinancialManagementPanel-*.js",
          "**/assets/BusinessToolsPanel-*.js",
          "**/assets/StaffManager-*.js",
          "**/assets/BranchManager-*.js",
          "**/assets/ShopSettingsPanel-*.js",
          "**/assets/OwnerActivityPanel-*.js",
          "**/assets/CashShiftsDashboard-*.js",
          "**/assets/financialService-*.js",
          // Owner-only helpers + install icons: runtime-cached on use,
          // not paid by every cashier first install.
          "**/assets/productCsv-*.js",
          "**/assets/ScanCooldownSetting-*.js",
          "**/icon-512.png",
          "**/icon-maskable-512.png",
          "**/apple-touch-icon.png"
        ],
        runtimeCaching: [
          {
            // Hashed lazy chunks (scanner + owner panels): cache-first is
            // safe because filenames change every deploy.
            urlPattern: ({ url, request }) =>
              url.origin === self.location.origin &&
              url.pathname.startsWith("/assets/") &&
              request.destination === "script",
            handler: "CacheFirst",
            options: {
              cacheName: "nexamint-pos-chunks",
              expiration: {
                maxEntries: 80,
                maxAgeSeconds: 60 * 60 * 24 * 30
              }
            }
          },
          {
            urlPattern: ({ request }) => request.destination === "image",
            handler: "CacheFirst",
            options: {
              cacheName: "nexamint-pos-images",
              expiration: {
                maxEntries: 80,
                maxAgeSeconds: 60 * 60 * 24 * 30
              }
            }
          }
        ]
      },
      devOptions: {
        enabled: true
      }
    })
  ]
});
