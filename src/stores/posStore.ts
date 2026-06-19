import { create } from "zustand";
import { persist } from "zustand/middleware";
import { defaultPreset, shopPresets } from "../data/presets";
import { defaultClients } from "../data/defaultClients";
import { demoProducts } from "../data/demoProducts";
import type {
  CartItem,
  CartTotals,
  ClientAccount,
  Counter,
  CreateClientInput,
  CreateProductInput,
  InventoryMovement,
  PosModule,
  Product,
  ProductVariant,
  SalesLedgerEntry,
  SessionRole,
  ShopPreset
} from "../types/pos";
import { scannedCodeCandidates, scannedCodeMatches } from "../utils/scanner";

interface TenantInventorySnapshot {
  products: Product[];
  inventoryMovements: InventoryMovement[];
  salesLedger: SalesLedgerEntry[];
}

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
  products: Product[];
  inventoryMovements: InventoryMovement[];
  salesLedger: SalesLedgerEntry[];
  tenantInventory: Record<string, TenantInventorySnapshot>;
  activeCounterId: string;
  search: string;
  cart: CartItem[];
  discount: number;
  taxRate: number;
  forceOffline: boolean;
  setStoreProfile: (storeName: string, cashierName: string) => void;
  unlockWithPin: (pin: string) => boolean;
  unlockClientSession: (clientId: string, pin: string) => boolean;
  unlockAdmin: (pin: string) => boolean;
  unlockAdminSession: () => void;
  lockTerminal: () => void;
  setPreset: (presetId: string) => void;
  setActiveClient: (clientId: string) => void;
  createClient: (input: CreateClientInput) => ClientAccount;
  mergeClients: (clients: ClientAccount[]) => void;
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
  adjustStock: (productId: string, quantityChange: number, reason?: string) => InventoryMovement | undefined;
  setProductsForActiveTenant: (products: Product[]) => void;
  addProductToCart: (product: Product, variant?: ProductVariant) => void;
  addManualItem: (name: string, price: number, counterId: string) => void;
  addByScannedCode: (code: string) => Product | undefined;
  updateQuantity: (lineId: string, quantity: number) => void;
  removeLine: (lineId: string) => void;
  setDiscount: (discount: number) => void;
  completeSale: (createdAt?: string) => SalesLedgerEntry[];
  clearCart: () => void;
}

function uniqueLineId(product: Product, variant?: ProductVariant) {
  return [product.id, variant?.id ?? "base"].join(":");
}

export function calculateCartTotals(cart: CartItem[], discount: number, taxRate: number): CartTotals {
  const subtotal = cart.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const boundedDiscount = Math.max(0, Math.min(discount, subtotal));
  const taxable = Math.max(0, subtotal - boundedDiscount);
  const tax = Math.round(taxable * taxRate);
  return {
    subtotal,
    discount: boundedDiscount,
    tax,
    total: taxable + tax
  };
}

function applyPreset(preset: ShopPreset) {
  return {
    selectedPresetId: preset.id,
    enabledModules: preset.modules,
    counters: preset.counters,
    activeCounterId: "all"
  };
}

function tenantKeyForClient(client: ClientAccount | undefined) {
  return client?.storeId ?? client?.id ?? "local-demo";
}

function withTenant(products: Product[], tenantId: string, storeId?: string) {
  return products.map((product) => ({
    ...product,
    tenantId,
    storeId
  }));
}

function emptyTenantInventory(): TenantInventorySnapshot {
  return {
    products: [],
    inventoryMovements: [],
    salesLedger: []
  };
}

function seededTenantInventory(client: ClientAccount): TenantInventorySnapshot {
  const tenantId = tenantKeyForClient(client);
  return {
    products: withTenant(demoProducts, tenantId, client.storeId),
    inventoryMovements: [],
    salesLedger: []
  };
}

function currentTenantInventory(state: POSState) {
  const client = state.clients.find((item) => item.id === state.activeClientId);
  const tenantId = tenantKeyForClient(client);
  return {
    tenantId,
    storeId: client?.storeId,
    tenantInventory: {
      ...state.tenantInventory,
      [tenantId]: {
        products: state.products,
        inventoryMovements: state.inventoryMovements,
        salesLedger: state.salesLedger
      }
    }
  };
}

function applyClient(client: ClientAccount, cashierName?: string, tenantData: TenantInventorySnapshot = emptyTenantInventory()) {
  return {
    activeClientId: client.id,
    storeName: client.businessName,
    cashierName: cashierName ?? "Cashier 01",
    selectedPresetId: client.presetId,
    enabledModules: client.modules,
    counters: client.counters,
    activeCounterId: "all",
    products: tenantData.products,
    inventoryMovements: tenantData.inventoryMovements,
    salesLedger: tenantData.salesLedger,
    cart: [],
    discount: 0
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

function movementFor(
  product: Product,
  quantityChange: number,
  quantityAfter: number,
  reason: string,
  tenantId?: string,
  storeId?: string
): InventoryMovement {
  return {
    id: `move-${crypto.randomUUID()}`,
    tenantId,
    storeId,
    productId: product.id,
    productName: product.name,
    sku: product.sku,
    counterId: product.counterId,
    movementType: quantityChange >= 0 ? "receive" : "adjustment",
    quantityChange,
    quantityAfter,
    unitCost: product.cost,
    reason,
    createdAt: new Date().toISOString()
  };
}

export function canClientOpen(client: ClientAccount | undefined) {
  if (!client?.isActive) {
    return false;
  }

  if (client.trialEndsAt && new Date(client.trialEndsAt).getTime() < Date.now()) {
    return false;
  }

  return true;
}

export const usePOSStore = create<POSState>()(
  persist(
    (set, get) => ({
      tenantInventory: {
        [tenantKeyForClient(defaultClients[0])]: seededTenantInventory(defaultClients[0])
      },
      storeName: defaultClients[0].businessName,
      cashierName: "Cashier 01",
      isUnlocked: false,
      sessionRole: "client",
      activeClientId: defaultClients[0].id,
      clients: defaultClients,
      selectedPresetId: defaultPreset.id,
      enabledModules: defaultPreset.modules,
      counters: defaultPreset.counters,
      products: seededTenantInventory(defaultClients[0]).products,
      inventoryMovements: [],
      salesLedger: [],
      activeCounterId: "all",
      search: "",
      cart: [],
      discount: 0,
      taxRate: 0,
      forceOffline: false,
      setStoreProfile: (storeName, cashierName) =>
        set({
          storeName: storeName.trim() || "NexaMint POS Store",
          cashierName: cashierName.trim() || "Cashier"
        }),
      unlockWithPin: (pin) => {
        const state = get();
        const client = state.clients.find((item) => item.id === state.activeClientId);
        const isValid = Boolean(canClientOpen(client) && pin === client?.cashierPin);
        if (isValid) {
          const saved = currentTenantInventory(state);
          const tenantData = saved.tenantInventory[tenantKeyForClient(client)] ?? emptyTenantInventory();
          set({
            tenantInventory: saved.tenantInventory,
            ...(client ? applyClient(client, state.cashierName, tenantData) : {}),
            isUnlocked: true,
            sessionRole: "client"
          });
        }
        return isValid;
      },
      unlockClientSession: (clientId, pin) => {
        const state = get();
        const client = state.clients.find((item) => item.id === clientId);
        const isValid = Boolean(canClientOpen(client) && pin === client?.cashierPin);
        if (isValid && client) {
          const saved = currentTenantInventory(state);
          const tenantData = saved.tenantInventory[tenantKeyForClient(client)] ?? emptyTenantInventory();
          set({
            tenantInventory: saved.tenantInventory,
            ...applyClient(client, state.cashierName, tenantData),
            isUnlocked: true,
            sessionRole: "client"
          });
        }
        return isValid;
      },
      unlockAdmin: (pin) => {
        const isValid = pin === "9999";
        if (isValid) {
          set({ isUnlocked: true, sessionRole: "super_admin" });
        }
        return isValid;
      },
      unlockAdminSession: () => set({ isUnlocked: true, sessionRole: "super_admin" }),
      lockTerminal: () => set({ isUnlocked: false, sessionRole: "client", cart: [], discount: 0 }),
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
        set({
          tenantInventory: saved.tenantInventory,
          ...applyClient(client, state.cashierName, tenantData)
        });
      },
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
          modules: input.modules.length ? input.modules : preset.modules,
          counters: preset.counters,
          monthlyPrice: input.monthlyPrice,
          setupFee: input.setupFee,
          trialEndsAt: trialEndFromDays(input.trialDays),
          isActive: true,
          cashierPin: input.cashierPin || "1234",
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
            ...applyClient(client, state.cashierName, tenantData)
          };
        });
        return client;
      },
      mergeClients: (incomingClients) =>
        set((state) => {
          const merged = [...state.clients];
          for (const incomingClient of incomingClients) {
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
                cashierPin: merged[matchIndex].cashierPin || incomingClient.cashierPin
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
            ...(activeClient ? applyClient(activeClient, state.cashierName, tenantData) : {})
          };
        }),
      replaceClientsForSession: (incomingClients) =>
        set((state) => {
          const saved = currentTenantInventory(state);
          const activeClient = incomingClients[0];
          const tenantData = activeClient
            ? saved.tenantInventory[tenantKeyForClient(activeClient)] ?? emptyTenantInventory()
            : emptyTenantInventory();
          return {
            tenantInventory: saved.tenantInventory,
            clients: incomingClients,
            ...(activeClient
              ? applyClient(activeClient, state.cashierName, tenantData)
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
                  discount: 0
                })
          };
        }),
      updateClientModules: (clientId, modules) =>
        set((state) => {
          const clients = state.clients.map((client) =>
            client.id === clientId ? { ...client, modules, updatedAt: new Date().toISOString() } : client
          );
          const saved = currentTenantInventory(state);
          const activeClient = clients.find((client) => client.id === state.activeClientId);
          const tenantData = activeClient
            ? saved.tenantInventory[tenantKeyForClient(activeClient)] ?? emptyTenantInventory()
            : emptyTenantInventory();
          return {
            tenantInventory: saved.tenantInventory,
            clients,
            ...(activeClient ? applyClient(activeClient, state.cashierName, tenantData) : {})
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
          const hasModule = state.enabledModules.includes(module);
          const enabledModules = hasModule
            ? state.enabledModules.filter((item) => item !== module)
            : [...state.enabledModules, module];
          const clients = state.clients.map((client) =>
            client.id === state.activeClientId
              ? { ...client, modules: enabledModules, updatedAt: new Date().toISOString() }
              : client
          );
          return { enabledModules, clients };
        }),
      createCounter: (input) => {
        let createdCounter: Counter = {
          id: `counter-${crypto.randomUUID()}`,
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
          id: crypto.randomUUID(),
          tenantId: activeTenant.tenantId,
          storeId: activeTenant.storeId,
          name,
          sku,
          barcode: input.barcode?.trim() || undefined,
          qrCode: input.qrCode?.trim() || undefined,
          counterId: input.counterId,
          category,
          price: Math.max(0, boundedNumber(input.price)),
          cost,
          stock,
          lowStockThreshold: Math.max(0, boundedNumber(input.lowStockThreshold)),
          trackingModes: input.trackingModes.length ? input.trackingModes : ["simple"],
          color: input.color || productColor(`${name}-${sku}`)
        };

        const openingMovement = stock > 0
          ? movementFor(product, stock, stock, "Opening stock", activeTenant.tenantId, activeTenant.storeId)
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
      adjustStock: (productId, quantityChange, reason) => {
        const amount = boundedNumber(quantityChange);
        if (!amount) {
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
              activeTenant.storeId
            );
            return {
              ...product,
              stock: nextStock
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
      setProductsForActiveTenant: (products) =>
        set((state) => {
          const activeTenant = currentTenantInventory(state);
          const tenantProducts = withTenant(products, activeTenant.tenantId, activeTenant.storeId);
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
      addProductToCart: (product, variant) =>
        set((state) => {
          const lineId = uniqueLineId(product, variant);
          const existing = state.cart.find((item) => item.lineId === lineId);
          const availableStock = variant?.stock ?? product.stock;
          const existingQuantity = existing?.quantity ?? 0;
          if (availableStock <= existingQuantity) {
            return {};
          }
          const firstLot = product.lots?.[0];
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
            unitPrice: product.price + (variant?.priceDelta ?? 0),
            unitCost: product.cost,
            quantity: 1,
            variantLabel: variant?.label,
            batchNumber: firstLot?.batchNumber,
            serialNumber: product.trackingModes.includes("serial") ? firstLot?.serialNumber : undefined,
            warrantyMonths: product.trackingModes.includes("warranty") ? firstLot?.warrantyMonths : undefined
          };

          return { cart: [...state.cart, newLine] };
        }),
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
              quantity: 1
            }
          ]
        })),
      addByScannedCode: (code) => {
        const state = get();
        const candidates = scannedCodeCandidates(code);
        if (!candidates.length) {
          return undefined;
        }
        const product = state.products.find((item) => {
          const variantMatch = item.variants?.some(
            (variant) => scannedCodeMatches(variant.barcode, candidates) || scannedCodeMatches(variant.sku, candidates)
          );
          return (
            scannedCodeMatches(item.barcode, candidates) ||
            scannedCodeMatches(item.qrCode, candidates) ||
            scannedCodeMatches(item.sku, candidates) ||
            variantMatch
          );
        });

        if (!product) {
          return undefined;
        }

        const variant = product.variants?.find(
          (item) => scannedCodeMatches(item.barcode, candidates) || scannedCodeMatches(item.sku, candidates)
        );
        state.addProductToCart(product, variant);
        return product;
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
              const availableStock = item.productId === "manual" ? quantity : variant?.stock ?? product?.stock ?? 0;
              return {
                ...item,
                quantity: Math.min(Math.max(0, quantity), availableStock)
              };
            })
            .filter((item) => item.quantity > 0)
        })),
      removeLine: (lineId) => set((state) => ({ cart: state.cart.filter((item) => item.lineId !== lineId) })),
      setDiscount: (discount) => set({ discount }),
      completeSale: (createdAt = new Date().toISOString()) => {
        const state = get();
        const activeTenant = currentTenantInventory(state);
        const saleEntries: SalesLedgerEntry[] = [];
        const saleMovements: InventoryMovement[] = [];

        const products = state.products.map((product) => {
          const productLines = state.cart.filter((line) => line.productId === product.id);
          if (!productLines.length) {
            return product;
          }

          let nextStock = product.stock;
          let variants = product.variants;

          for (const line of productLines) {
            const quantity = Math.max(0, line.quantity);
            const revenue = line.unitPrice * quantity;
            const cost = (line.unitCost ?? product.cost) * quantity;
            const grossProfit = revenue - cost;
            saleEntries.push({
              id: `sale-ledger-${crypto.randomUUID()}`,
              tenantId: activeTenant.tenantId,
              storeId: activeTenant.storeId,
              productId: product.id,
              productName: line.variantLabel ? `${product.name} (${line.variantLabel})` : product.name,
              sku: line.sku,
              counterId: product.counterId,
              quantity,
              revenue,
              cost,
              grossProfit,
              createdAt
            });

            nextStock = Math.max(0, nextStock - quantity);
            if (line.variantId && variants) {
              variants = variants.map((variant) =>
                variant.id === line.variantId ? { ...variant, stock: Math.max(0, variant.stock - quantity) } : variant
              );
            }

            saleMovements.push({
              id: `move-${crypto.randomUUID()}`,
              tenantId: activeTenant.tenantId,
              storeId: activeTenant.storeId,
              productId: product.id,
              variantId: line.variantId,
              productName: product.name,
              sku: line.sku,
              counterId: product.counterId,
              movementType: "sale",
              quantityChange: -quantity,
              quantityAfter: nextStock,
              unitCost: line.unitCost ?? product.cost,
              reason: "POS sale",
              createdAt
            });
          }

          return {
            ...product,
            stock: nextStock,
            variants
          };
        });

        const manualLines = state.cart.filter((line) => line.productId === "manual");
        for (const line of manualLines) {
          const revenue = line.unitPrice * line.quantity;
          saleEntries.push({
            id: `sale-ledger-${crypto.randomUUID()}`,
            tenantId: activeTenant.tenantId,
            storeId: activeTenant.storeId,
            productId: line.productId,
            productName: line.productName,
            sku: line.sku,
            counterId: line.counterId,
            quantity: line.quantity,
            revenue,
            cost: (line.unitCost ?? 0) * line.quantity,
            grossProfit: revenue - (line.unitCost ?? 0) * line.quantity,
            createdAt
          });
        }

        set((current) => ({
          products,
          inventoryMovements: [...saleMovements, ...current.inventoryMovements],
          salesLedger: [...saleEntries, ...current.salesLedger],
          tenantInventory: {
            ...activeTenant.tenantInventory,
            [activeTenant.tenantId]: {
              products,
              inventoryMovements: [...saleMovements, ...current.inventoryMovements],
              salesLedger: [...saleEntries, ...current.salesLedger]
            }
          }
        }));

        return saleEntries;
      },
      clearCart: () => set({ cart: [], discount: 0 })
    }),
    {
      name: "general-pos-store",
      version: 3,
      migrate: (persistedState) => {
        const previous = persistedState as Partial<POSState>;

        return {
          selectedPresetId: defaultPreset.id,
          storeName: "NexaMint POS",
          cashierName: previous.cashierName ?? "Cashier 01",
          activeClientId: "",
          clients: [],
          enabledModules: defaultPreset.modules,
          counters: defaultPreset.counters,
          products: demoProducts,
          inventoryMovements: [],
          salesLedger: [],
          tenantInventory: {},
          activeCounterId: "all",
          cart: [],
          discount: 0,
          taxRate: previous.taxRate ?? 0,
          forceOffline: previous.forceOffline ?? false
        };
      },
      partialize: (state) => {
        const activeClient = state.clients.find((client) => client.id === state.activeClientId);
        const clientScopedState = state.sessionRole === "client" && activeClient;
        const tenantId = tenantKeyForClient(activeClient);
        const activeTenantInventory = {
          products: state.products,
          inventoryMovements: state.inventoryMovements,
          salesLedger: state.salesLedger
        };

        return {
          selectedPresetId: clientScopedState ? state.selectedPresetId : defaultPreset.id,
          storeName: clientScopedState ? state.storeName : "NexaMint POS",
          cashierName: state.cashierName,
          activeClientId: clientScopedState ? state.activeClientId : "",
          clients: clientScopedState ? [activeClient] : [],
          enabledModules: clientScopedState ? state.enabledModules : defaultPreset.modules,
          counters: clientScopedState ? state.counters : defaultPreset.counters,
          products: clientScopedState ? state.products : demoProducts,
          inventoryMovements: clientScopedState ? state.inventoryMovements : [],
          salesLedger: clientScopedState ? state.salesLedger : [],
          tenantInventory: clientScopedState ? { [tenantId]: activeTenantInventory } : {},
          activeCounterId: "all",
          cart: clientScopedState ? state.cart : [],
          discount: clientScopedState ? state.discount : 0,
          taxRate: state.taxRate,
          forceOffline: state.forceOffline
        };
      }
    }
  )
);
