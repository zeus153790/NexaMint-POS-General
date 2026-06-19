# 🏪 General-Purpose POS System — Full Implementation Plan

A production-ready, general-purpose Point-of-Sale system built as a **PWA (Progressive Web App)** using **React + TypeScript + Vite** on the frontend and **Supabase** (PostgreSQL + Auth + Realtime + Storage) on the backend. Designed to be distributed to clothes shops, mini marts, car accessories shops, and any retail business.

---

## Implementation Status — Phase 1 Starter

The workspace now contains a working React/Vite POS starter that implements the first practical layer of this plan:

- Modular shop presets and per-store module toggles.
- Counter/department filtering for products and reports.
- Manual item entry, product tile sales, camera scanner modal, and hardware scanner listener.
- Offline transaction queue using IndexedDB so sales can be saved while internet is down.
- Browser receipt printing plus a WebSerial ESC/POS thermal-printer path.
- Product tracking fields for variants, batch, expiry, serial number, and warranty.
- Supabase schema draft in `supabase/migrations/0001_general_pos_core.sql` with explicit grants and RLS.
- Owner-admin side added for Zeus-style client creation and module assignment, based on the previous restaurant POS `super_admin` flow.
- Client terminal side now loads the active client's preset, modules, counters, and PIN.
- Supabase Edge Function scaffold added for production-style client provisioning: create Auth owner, store, platform client, modules, preset settings, and counters from the owner admin side.
- Owner admin refresh and remote update paths added: provisioned clients can be loaded from Supabase, module toggles can push to `platform_clients` + `store_modules`, and activation status can push to Supabase.
- Supabase owner-admin login added: a real Auth user with `app_metadata.role = "super_admin"` can open the owner admin side.
- Provisioned client-owner login added: client owners can sign in, load their store/modules/counters/cashier PIN, then open their terminal with the cashier PIN.
- Offline sale sync upgraded from event-only storage to `public.record_offline_transaction(jsonb)`, which writes queued sales into `transactions`, `transaction_items`, `payments`, and `offline_sync_events` under RLS.
- Production setup checklist added in `docs/supabase-production-setup.md`.
- Production RLS tightened so client owners can read assigned modules/preset settings but cannot grant themselves paid modules; only `super_admin` can change `platform_clients.modules` and `store_modules`.
- Supabase smoke test added for backend readiness, including optional full flow for super-admin provisioning, client-owner login, module write protection, and offline sale sync.

---

## System Architecture Overview

```mermaid
graph TB
    subgraph "Client Layer (PWA)"
        A["📱 POS Terminal<br/>React + TypeScript"]
        B["📸 Camera Scanner<br/>QR / Barcode"]
        C["🔌 USB/BT Scanner<br/>Hardware Input"]
        D["🖨️ Receipt Printer<br/>ESC/POS + Browser"]
    end

    subgraph "Backend Layer (Supabase)"
        E["🔐 Auth<br/>Supabase Auth"]
        F["🗄️ Database<br/>PostgreSQL"]
        G["⚡ Realtime<br/>Live Sync"]
        H["📦 Storage<br/>Product Images"]
        I["⚙️ Edge Functions<br/>Business Logic"]
    end

    subgraph "External Services"
        J["💳 KBZPay / WavePay<br/>QR Payment"]
        K["📊 Analytics<br/>Reports Engine"]
    end

    A --> E
    A --> F
    A --> G
    B --> A
    C --> A
    A --> D
    A --> J
    F --> K
    I --> J
```

---

## Technology Stack

| Layer | Technology | Why |
|-------|-----------|-----|
| **Frontend** | React 19 + TypeScript + Vite | Already set up, fast, type-safe |
| **Styling** | Vanilla CSS with CSS variables | Maximum control, theming support |
| **State Management** | Zustand | Lightweight, perfect for POS state |
| **Routing** | React Router v7 | Multi-page navigation |
| **QR/Barcode Scanning** | `html5-qrcode` + `quagga2` | Camera-based scanning, supports QR + barcode |
| **Receipt Printing** | `escpos-buffer` + Web Print API | ESC/POS thermal printers + browser fallback |
| **Backend** | Supabase (PostgreSQL + Auth + Realtime) | Managed backend, real-time sync |
| **i18n** | `react-i18next` | English + Myanmar language support |
| **PWA** | `vite-plugin-pwa` | Offline support, installable app |
| **Charts** | `recharts` | Sales analytics & reports |
| **Icons** | `lucide-react` (already installed) | Consistent icon set |

---

## Database Schema Design

```mermaid
erDiagram
    STORES ||--o{ EMPLOYEES : has
    STORES ||--o{ PRODUCTS : sells
    STORES ||--o{ TRANSACTIONS : records
    STORES ||--o{ INVENTORY : tracks
    STORES ||--o{ SUPPLIERS : sources_from

    PRODUCTS ||--o{ PRODUCT_VARIANTS : has
    PRODUCTS ||--o{ TRANSACTION_ITEMS : sold_in
    PRODUCTS }o--|| CATEGORIES : belongs_to
    PRODUCTS }o--o{ SUPPLIERS : supplied_by

    TRANSACTIONS ||--o{ TRANSACTION_ITEMS : contains
    TRANSACTIONS }o--o| CUSTOMERS : made_by
    TRANSACTIONS }o--|| EMPLOYEES : processed_by
    TRANSACTIONS ||--o{ PAYMENTS : paid_with

    CUSTOMERS ||--o{ LOYALTY_POINTS : earns
    
    PROMOTIONS ||--o{ PROMOTION_RULES : has
    
    INVENTORY ||--o{ STOCK_MOVEMENTS : tracks
    
    SUPPLIERS ||--o{ PURCHASE_ORDERS : receives
    PURCHASE_ORDERS ||--o{ PURCHASE_ORDER_ITEMS : contains

    STORES {
        uuid id PK
        text name
        text address
        text phone
        text currency
        jsonb settings
        text timezone
    }

    EMPLOYEES {
        uuid id PK
        uuid store_id FK
        text name
        text email
        text role "owner|manager|cashier"
        text pin_code "4-digit for quick login"
        boolean is_active
        timestamp last_clock_in
    }

    CATEGORIES {
        uuid id PK
        uuid store_id FK
        text name
        text name_mm "Myanmar name"
        text icon
        integer sort_order
    }

    PRODUCTS {
        uuid id PK
        uuid store_id FK
        uuid category_id FK
        text name
        text name_mm "Myanmar name"
        text sku
        text barcode
        text qr_code
        decimal price
        decimal cost_price
        text unit "pcs|kg|ltr|box"
        text image_url
        boolean is_active
        boolean track_inventory
        jsonb custom_fields
    }

    PRODUCT_VARIANTS {
        uuid id PK
        uuid product_id FK
        text name "e.g. Size L, Red"
        text sku
        text barcode
        decimal price_adjustment
        boolean is_active
    }

    TRANSACTIONS {
        uuid id PK
        uuid store_id FK
        uuid employee_id FK
        uuid customer_id FK
        text transaction_number "auto-generated"
        text status "pending|completed|voided|refunded"
        decimal subtotal
        decimal tax_amount
        decimal discount_amount
        decimal total
        text notes
        timestamp created_at
    }

    TRANSACTION_ITEMS {
        uuid id PK
        uuid transaction_id FK
        uuid product_id FK
        uuid variant_id FK
        text product_name "snapshot"
        decimal unit_price "snapshot"
        decimal quantity
        decimal discount
        decimal line_total
    }

    PAYMENTS {
        uuid id PK
        uuid transaction_id FK
        text method "cash|kbzpay|wavepay|bank_transfer"
        decimal amount
        text reference_number
        text status "pending|completed|failed"
        jsonb metadata
        timestamp paid_at
    }

    CUSTOMERS {
        uuid id PK
        uuid store_id FK
        text name
        text phone
        text email
        integer total_points
        decimal total_spent
        timestamp last_visit
    }

    LOYALTY_POINTS {
        uuid id PK
        uuid customer_id FK
        uuid transaction_id FK
        integer points
        text type "earn|redeem"
        text description
        timestamp created_at
    }

    PROMOTIONS {
        uuid id PK
        uuid store_id FK
        text name
        text type "percentage|fixed|bogo|bundle"
        decimal value
        timestamp start_date
        timestamp end_date
        boolean is_active
        jsonb conditions
    }

    PROMOTION_RULES {
        uuid id PK
        uuid promotion_id FK
        text rule_type "min_quantity|min_amount|category|product"
        text rule_value
    }

    INVENTORY {
        uuid id PK
        uuid store_id FK
        uuid product_id FK
        uuid variant_id FK
        integer quantity
        integer low_stock_threshold
        timestamp last_updated
    }

    STOCK_MOVEMENTS {
        uuid id PK
        uuid inventory_id FK
        uuid employee_id FK
        text type "sale|purchase|adjustment|return|transfer"
        integer quantity_change
        integer quantity_after
        text reason
        timestamp created_at
    }

    SUPPLIERS {
        uuid id PK
        uuid store_id FK
        text name
        text contact_person
        text phone
        text email
        text address
    }

    PURCHASE_ORDERS {
        uuid id PK
        uuid store_id FK
        uuid supplier_id FK
        uuid employee_id FK
        text po_number
        text status "draft|ordered|received|cancelled"
        decimal total_amount
        timestamp expected_date
        timestamp received_date
    }

    PURCHASE_ORDER_ITEMS {
        uuid id PK
        uuid purchase_order_id FK
        uuid product_id FK
        integer quantity_ordered
        integer quantity_received
        decimal unit_cost
    }
```

---

## Implementation Phases

We'll build this in **6 phases**, from core POS to production-ready. Each phase builds on the previous one.

---

### 🔵 Phase 1 — Core POS Engine (Foundation)
**Goal**: A working POS that can scan items, build a cart, and process a sale.

#### 1.1 Project Setup & Architecture
- Restructure the existing Vite+React project for POS
- Set up folder structure:
  ```
  src/
  ├── components/        # Reusable UI components
  │   ├── common/        # Buttons, Inputs, Modals, etc.
  │   ├── pos/           # POS-specific components
  │   ├── scanner/       # QR/Barcode scanner
  │   └── receipt/       # Receipt templates
  ├── pages/             # Page-level views
  ├── stores/            # Zustand state stores
  ├── hooks/             # Custom React hooks
  ├── services/          # API services (Supabase)
  ├── utils/             # Helpers, formatters
  ├── types/             # TypeScript type definitions
  ├── i18n/              # Internationalization
  │   ├── en/
  │   └── mm/
  └── styles/            # Global styles & themes
  ```
- Install core dependencies: `zustand`, `react-router-dom`, `@supabase/supabase-js`
- Set up CSS design system (colors, typography, spacing, components)
- Configure environment variables for Supabase

#### 1.2 Supabase Setup
- Create Supabase project
- Set up core tables: `stores`, `products`, `categories`, `transactions`, `transaction_items`, `payments`
- Configure Row Level Security (RLS) policies
- Set up Supabase Auth (email/password for owners, PIN for cashiers)
- Create database functions for transaction number generation

#### 1.3 Authentication & Store Setup
- **Login screen**: Email/password for owners/managers
- **PIN entry screen**: Quick 4-digit PIN for cashier shift login
- **Store setup wizard**: First-time store configuration (name, currency, tax rate)
- **Role-based access**: Owner > Manager > Cashier permission levels

#### 1.4 Product Management (Basic)
- **Product list view** with search and category filter
- **Add/edit product** form: name, SKU, barcode, price, cost, category, image
- **Category management**: Create/edit categories
- **Product image upload** via Supabase Storage
- **Barcode/QR generation** for products that don't have one

#### 1.5 POS Terminal Screen (The Core)
This is the main cashier interface — the heart of the system.

```
┌─────────────────────────────────────────────────────────────────┐
│  🏪 Store Name          👤 Cashier: Mg Mg        🌐 EN/MM     │
├──────────────────────────────────┬──────────────────────────────┤
│                                  │                              │
│  [📸 Scan]  [🔍 Search Product]  │   🛒 Current Sale            │
│                                  │                              │
│  ┌─────────────────────────────┐ │   Item 1        x2   4,000  │
│  │  Category Tabs              │ │   Item 2        x1   2,500  │
│  │  [All] [Food] [Drinks] ... │ │   Item 3        x3   7,500  │
│  └─────────────────────────────┘ │                              │
│                                  │   ─────────────────────────  │
│  ┌──────┐ ┌──────┐ ┌──────┐    │   Subtotal:         14,000  │
│  │ 🍎   │ │ 🥤   │ │ 📦   │    │   Discount:          -500   │
│  │Apple │ │ Coke │ │ Box  │    │   Tax (5%):           675   │
│  │1,000 │ │1,500 │ │2,500 │    │   ─────────────────────────  │
│  └──────┘ └──────┘ └──────┘    │   TOTAL:            14,175  │
│  ┌──────┐ ┌──────┐ ┌──────┐    │                              │
│  │ 🧴   │ │ 📱   │ │ 🔧   │    │   [💰 Cash] [📱 KBZPay]     │
│  │Soap  │ │Phone │ │Wrench│    │   [💳 WavePay] [🔀 Split]   │
│  │ 800  │ │5,000 │ │3,000 │    │                              │
│  └──────┘ └──────┘ └──────┘    │   [ 🗑️ Clear ] [✅ Pay Now ] │
│                                  │                              │
├──────────────────────────────────┴──────────────────────────────┤
│  [📋 Orders] [📦 Inventory] [📊 Reports] [⚙️ Settings]        │
└─────────────────────────────────────────────────────────────────┘
```

- **Product grid**: Touch-friendly product tiles with images, names, prices
- **Category tabs**: Quick filter by category
- **Cart panel**: Live cart with quantity adjusters, line totals
- **Quick search**: Type product name or SKU to find items
- **Quantity adjustment**: +/- buttons, or tap to enter custom quantity
- **Line item actions**: Remove item, apply item-level discount
- **Running totals**: Subtotal, discount, tax, grand total — all live-updating

#### 1.6 Scanner Integration
- **Camera scanner component**: Opens phone camera, detects QR codes and barcodes
  - Uses `html5-qrcode` library
  - Supports: QR Code, EAN-13, EAN-8, UPC-A, Code-128, Code-39
  - Auto-lookup: Scanned code → search products table → add to cart
  - Audio feedback: Beep sound on successful scan
  - Visual feedback: Green flash overlay on scan
- **Hardware scanner support**: Listen for keyboard input from USB/Bluetooth scanners
  - Scanners typically send keystrokes ending with Enter
  - Intercept rapid keystroke sequences → detect as barcode input
  - Auto-add to cart on Enter

#### 1.7 Payment Processing
- **Cash payment flow**:
  - Enter amount received
  - Auto-calculate change
  - Quick denomination buttons (500, 1000, 5000, 10000 MMK)
- **QR payment flow (KBZPay/WavePay)**:
  - Display store's QR code for customer to scan
  - Manual confirmation by cashier (mark as paid)
  - Store reference number
- **Split payment**: Partial cash + partial QR payment
- **Transaction completion**: Save to database, update inventory, trigger receipt

#### 1.8 Receipt Printing
- **ESC/POS thermal printer support**:
  - Connect via WebUSB API or WebSerial API
  - Format receipt with store logo, items, totals, payment info
  - Support 58mm and 80mm paper widths
  - Print QR code on receipt (for returns/warranty)
- **Browser print fallback**:
  - Generate HTML receipt
  - Open browser print dialog
  - Optimized CSS for receipt paper size
- **Receipt template** includes:
  - Store name, address, phone
  - Transaction number & date/time
  - Cashier name
  - Itemized list with quantities and prices
  - Subtotal, discounts, tax, total
  - Payment method & change given
  - Footer message (customizable)
  - QR code linking to digital receipt

---

### 🟢 Phase 2 — Inventory Management
**Goal**: Track stock levels, get alerts, manage product lifecycle.

- **Stock tracking**: Real-time quantity per product/variant
- **Low stock alerts**: Configurable threshold, visual badges on products
- **Stock adjustment**: Manual add/remove with reason codes
- **Stock movement log**: Full audit trail of all stock changes
- **Automatic deduction**: Stock decreases on each sale
- **Stock return**: Increase stock on refunds/returns

---

### 🟡 Phase 3 — Employee & Customer Management
**Goal**: Multi-user support with roles, plus customer loyalty.

#### Employee Management
- **Employee CRUD**: Add/edit/deactivate employees
- **Role-based permissions**: 
  - **Owner**: Full access, all settings, reports, multi-store
  - **Manager**: Products, inventory, reports, refunds
  - **Cashier**: POS terminal, view-only products
- **PIN-based quick login**: Cashier enters 4-digit PIN to start shift
- **Clock in/out**: Track work hours
- **Activity log**: Who did what, when

#### Customer Management
- **Customer profiles**: Name, phone, purchase history
- **Loyalty points system**: Configurable earn rate (e.g., 1 point per 1000 MMK)
- **Points redemption**: Apply points as discount
- **Customer lookup**: Search by phone at checkout
- **Purchase history**: View past transactions per customer

---

### 🟠 Phase 4 — Promotions, Discounts & Suppliers
**Goal**: Drive sales with promotions, manage supply chain.

#### Promotions & Discounts
- **Percentage discount**: 10% off entire sale or specific items
- **Fixed amount discount**: 500 MMK off
- **Buy-One-Get-One (BOGO)**: Buy 2, get 1 free
- **Bundle deals**: Buy items A + B for special price
- **Time-based promotions**: Happy hour, weekend specials
- **Coupon codes**: Generate and redeem coupon codes
- **Auto-apply rules**: Automatically apply when conditions are met

#### Supplier Management
- **Supplier directory**: Name, contact, products supplied
- **Purchase orders**: Create PO, send to supplier, receive goods
- **Receiving workflow**: Match received items against PO, update inventory
- **Cost tracking**: Track cost prices from different suppliers

---

### 🔴 Phase 5 — Reports, Analytics & Multi-Store
**Goal**: Business intelligence and scaling to multiple locations.

#### Reports & Analytics
- **Dashboard**: Today's sales, top products, hourly sales chart
- **Sales reports**: Daily, weekly, monthly, custom date range
- **Product reports**: Best sellers, slow movers, profit margins
- **Employee reports**: Sales per cashier, shift performance
- **Inventory reports**: Stock value, turnover rate, dead stock
- **Payment reports**: Breakdown by payment method
- **Export**: Download reports as CSV/PDF
- **Visual charts**: Bar, line, pie charts using Recharts

#### Multi-Store Support
- **Store management**: Add/manage multiple store locations
- **Centralized dashboard**: View all stores' performance
- **Product sync**: Share product catalog across stores
- **Inter-store transfer**: Transfer stock between locations
- **Store-specific pricing**: Different prices per location
- **Consolidated reports**: Combined analytics across all stores

---

### 🟣 Phase 6 — Production Hardening & Distribution
**Goal**: Make it bulletproof, installable, and ready to distribute.

#### PWA & Offline Support
- **Service Worker**: Cache critical assets for offline use
- **IndexedDB sync**: Queue transactions offline, sync when online
- **Install prompt**: "Add to Home Screen" for native-like experience
- **Background sync**: Retry failed syncs automatically
- **Offline indicator**: Show online/offline status

#### Internationalization (i18n)
- **English + Myanmar** language support throughout
- **Language switcher**: Toggle in settings and on POS screen
- **RTL-ready structure**: (for future languages)
- **Localized number/currency formatting**: MMK, commas, etc.

#### Security & Hardening
- **Supabase RLS**: Row-level security on all tables
- **Input validation**: Sanitize all user inputs
- **HTTPS enforcement**: Secure connections only
- **Session management**: Auto-logout after inactivity
- **Audit logging**: Track all critical actions
- **Data backup**: Automated Supabase backups

#### Performance Optimization
- **Code splitting**: Lazy-load routes and heavy components
- **Image optimization**: Compress product images on upload
- **Virtual scrolling**: For large product lists
- **Memoization**: Prevent unnecessary re-renders
- **Database indexing**: Optimize frequent queries

#### Distribution & Deployment
- **Deployment**: Vercel or Cloudflare Pages for the PWA
- **Custom domains**: Each shop can have their own subdomain
- **Onboarding flow**: Step-by-step setup wizard for new shops
- **Documentation**: User manual in English + Myanmar
- **Licensing**: Configurable per-store licensing system

---

## Core User Flows

### Flow 1: Making a Sale (Primary Flow)

```mermaid
flowchart TD
    A["Cashier logs in<br/>(PIN entry)"] --> B["POS Terminal opens"]
    B --> C{"How to add items?"}
    
    C -->|"📸 Camera Scan"| D["Open camera scanner"]
    C -->|"🔌 Hardware Scanner"| E["Scan with USB/BT scanner"]
    C -->|"🔍 Search"| F["Type product name/SKU"]
    C -->|"👆 Tap"| G["Tap product tile in grid"]
    
    D --> H["Barcode/QR detected"]
    E --> H
    F --> H["Product found"]
    G --> H
    
    H --> I["Product added to cart"]
    I --> J{"Add more items?"}
    J -->|Yes| C
    J -->|No| K["Review cart & totals"]
    
    K --> L{"Apply discount?"}
    L -->|Yes| M["Enter discount"]
    L -->|No| N["Tap Pay Now"]
    M --> N
    
    N --> O{"Payment method?"}
    O -->|"💰 Cash"| P["Enter amount received<br/>Show change"]
    O -->|"📱 QR Pay"| Q["Display store QR<br/>Customer scans & pays"]
    O -->|"🔀 Split"| R["Enter partial amounts<br/>per method"]
    
    P --> S["Complete transaction"]
    Q --> S
    R --> S
    
    S --> T["Save to database"]
    T --> U["Update inventory"]
    U --> V["🖨️ Print receipt"]
    V --> W["Ready for next sale"]
```

### Flow 2: QR Scanning Detail

```mermaid
flowchart TD
    A["Cashier taps 📸 Scan button"] --> B["Camera opens<br/>(rear camera preferred)"]
    B --> C["Point at product barcode/QR"]
    C --> D{"Code detected?"}
    D -->|No| C
    D -->|Yes| E["🔊 Beep sound<br/>✅ Green flash"]
    E --> F{"Product found<br/>in database?"}
    F -->|Yes| G["Add to cart<br/>(quantity +1)"]
    F -->|No| H["Show 'Product not found'<br/>Option to create new product"]
    G --> I{"Scan more?"}
    I -->|Yes| C
    I -->|No| J["Close scanner<br/>Return to POS"]
    H --> I
```

### Flow 3: Receipt Printing

```mermaid
flowchart TD
    A["Transaction completed"] --> B{"Printer connected?"}
    B -->|"ESC/POS<br/>(USB/Serial)"| C["Format ESC/POS commands"]
    B -->|"No printer"| D["Generate HTML receipt"]
    B -->|"Browser print"| D
    
    C --> E["Send to thermal printer"]
    D --> F["Open print dialog"]
    
    E --> G["Receipt printed ✅"]
    F --> G
    
    G --> H{"Email receipt?"}
    H -->|Yes| I["Send digital receipt"]
    H -->|No| J["Done"]
    I --> J
```

---

## Proposed File Structure (Phase 1)

```
src/
├── components/
│   ├── common/
│   │   ├── Button.tsx
│   │   ├── Input.tsx
│   │   ├── Modal.tsx
│   │   ├── Badge.tsx
│   │   ├── Toast.tsx
│   │   ├── LoadingSpinner.tsx
│   │   └── LanguageToggle.tsx
│   ├── pos/
│   │   ├── POSTerminal.tsx          # Main POS layout
│   │   ├── ProductGrid.tsx          # Product tiles grid
│   │   ├── ProductTile.tsx          # Individual product card
│   │   ├── CategoryTabs.tsx         # Category filter tabs
│   │   ├── Cart.tsx                 # Shopping cart panel
│   │   ├── CartItem.tsx             # Individual cart item
│   │   ├── PaymentModal.tsx         # Payment flow modal
│   │   ├── CashPayment.tsx          # Cash payment form
│   │   ├── QRPayment.tsx            # QR payment display
│   │   ├── SplitPayment.tsx         # Split payment form
│   │   └── QuickSearch.tsx          # Product search bar
│   ├── scanner/
│   │   ├── CameraScanner.tsx        # Phone camera QR/barcode scanner
│   │   ├── ScannerOverlay.tsx       # Scanner UI overlay
│   │   └── useHardwareScanner.ts    # Hook for USB/BT scanner input
│   ├── receipt/
│   │   ├── ReceiptPreview.tsx       # Visual receipt preview
│   │   ├── ReceiptPrinter.ts        # ESC/POS printing logic
│   │   └── receiptTemplate.ts       # Receipt layout template
│   ├── products/
│   │   ├── ProductList.tsx          # Product management list
│   │   ├── ProductForm.tsx          # Add/edit product form
│   │   └── CategoryManager.tsx      # Category CRUD
│   └── auth/
│       ├── LoginPage.tsx            # Email/password login
│       ├── PINEntry.tsx             # Cashier PIN login
│       └── StoreSetupWizard.tsx     # First-time setup
├── pages/
│   ├── POSPage.tsx                  # POS terminal page
│   ├── ProductsPage.tsx             # Product management
│   ├── InventoryPage.tsx            # Stock management (Phase 2)
│   ├── CustomersPage.tsx            # Customer management (Phase 3)
│   ├── EmployeesPage.tsx            # Employee management (Phase 3)
│   ├── ReportsPage.tsx              # Analytics dashboard (Phase 5)
│   └── SettingsPage.tsx             # Store settings
├── stores/
│   ├── authStore.ts                 # Authentication state
│   ├── cartStore.ts                 # Shopping cart state
│   ├── productStore.ts              # Products state
│   └── settingsStore.ts             # App settings state
├── services/
│   ├── supabase.ts                  # Supabase client config
│   ├── authService.ts               # Auth operations
│   ├── productService.ts            # Product CRUD
│   ├── transactionService.ts        # Transaction operations
│   └── inventoryService.ts          # Inventory operations
├── hooks/
│   ├── useScanner.ts                # Combined camera + hardware scanner
│   ├── usePrinter.ts                # Receipt printing hook
│   ├── useOfflineSync.ts            # Offline queue + sync
│   └── useKeyboardShortcuts.ts      # POS keyboard shortcuts
├── utils/
│   ├── formatters.ts                # Currency, date formatters
│   ├── barcodeGenerator.ts          # Generate barcodes for products
│   ├── receiptFormatter.ts          # Format receipt data
│   └── validators.ts                # Input validation
├── types/
│   ├── product.ts                   # Product types
│   ├── transaction.ts               # Transaction types
│   ├── employee.ts                  # Employee types
│   └── store.ts                     # Store types
├── i18n/
│   ├── config.ts                    # i18n configuration
│   ├── en/
│   │   └── translation.json         # English strings
│   └── mm/
│       └── translation.json         # Myanmar strings
├── styles/
│   ├── variables.css                # CSS custom properties
│   ├── global.css                   # Global styles
│   ├── pos.css                      # POS-specific styles
│   └── receipt.css                  # Receipt print styles
├── App.tsx                          # Root component with routing
├── main.tsx                         # Entry point
└── vite-env.d.ts                    # Vite type declarations
```

---

## User Review Required

> [!IMPORTANT]
> **Supabase Project**: You'll need to create a Supabase project at [supabase.com](https://supabase.com) and provide the project URL and anon key. Do you already have a Supabase project, or should I guide you through creating one?

> [!IMPORTANT]
> **Phase 1 Scope**: I recommend we start with **Phase 1 only** (Core POS Engine) to get a working system first, then iterate. Phase 1 alone will give you: product management, camera + hardware scanning, cart, cash + QR payment, and receipt printing. Is this approach acceptable?

> [!WARNING]
> **QR Payment Integration**: KBZPay and WavePay don't have open public APIs for automated payment verification. The initial implementation will use **manual confirmation** (cashier clicks "Payment Received" after customer pays). For automated verification, we'd need to apply for merchant API access from KBZPay/WavePay. Is manual confirmation acceptable for now?

## Open Questions

> [!IMPORTANT]
> 1. **Tax Configuration**: What's the default tax rate? Is it included in displayed prices or added on top? (Myanmar standard is 5% commercial tax)
> 
> 2. **Currency**: Will this be MMK (Myanmar Kyat) only, or should we support multiple currencies from the start?
> 
> 3. **Existing Data**: Do you have any existing product catalogs or data to import, or will shops start from scratch?
> 
> 4. **Receipt Branding**: Should each shop be able to customize their receipt (logo, footer message, social media)?
>
> 5. **Do you want me to start building Phase 1 immediately after approval**, or do you want to discuss any changes to the plan first?

---

## Verification Plan

### Automated Tests
- Unit tests for cart calculations (subtotal, tax, discount, total)
- Unit tests for barcode/QR code detection and lookup
- Integration tests for Supabase CRUD operations
- E2E test: Complete sale flow from scan → pay → receipt

### Manual Verification
- Test camera scanning on physical phone (QR code + barcode)
- Test USB barcode scanner input detection
- Test ESC/POS receipt printing on thermal printer
- Test PWA installation on Android + iOS
- Test offline mode: make sales while disconnected, verify sync
- Test on tablet (landscape) and phone (portrait) layouts

---

## Estimated Timeline

| Phase | Description | Estimated Duration |
|-------|------------|-------------------|
| **Phase 1** | Core POS Engine | 3-4 sessions |
| **Phase 2** | Inventory Management | 1-2 sessions |
| **Phase 3** | Employee & Customer | 2-3 sessions |
| **Phase 4** | Promotions & Suppliers | 2-3 sessions |
| **Phase 5** | Reports & Multi-Store | 2-3 sessions |
| **Phase 6** | Production Hardening | 2-3 sessions |
| **Total** | **0% → 100%** | **~12-18 sessions** |
