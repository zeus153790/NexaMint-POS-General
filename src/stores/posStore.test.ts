import { beforeEach, describe, expect, it } from "vitest";
import { demoProducts } from "../data/demoProducts";
import { defaultPreset, shopPresets } from "../data/presets";
import type { Branch } from "../types/pos";
import { POS_MODULES } from "../types/pos";
import { calculateCartTotals, canClientOpen, persistableCart, restoredCart, usePOSStore } from "./posStore";

describe("calculateCartTotals", () => {
  it("calculates subtotal, bounded discount, tax, and total", () => {
    const totals = calculateCartTotals(
      [
        {
          lineId: "a",
          productId: "p-a",
          productName: "A",
          sku: "A",
          counterId: "food",
          unitPrice: 1000,
          quantity: 2
        },
        {
          lineId: "b",
          productId: "p-b",
          productName: "B",
          sku: "B",
          counterId: "food",
          unitPrice: 500,
          quantity: 1
        }
      ],
      300,
      0.05
    );

    expect(totals).toEqual({
      subtotal: 2500,
      discount: 300,
      tax: 110,
      roundingAdjustment: 0,
      total: 2310
    });
  });

  it("does not allow discount to exceed subtotal", () => {
    const totals = calculateCartTotals(
      [
        {
          lineId: "a",
          productId: "p-a",
          productName: "A",
          sku: "A",
          counterId: "food",
          unitPrice: 1000,
          quantity: 1
        }
      ],
      5000,
      0.05
    );

    expect(totals.discount).toBe(1000);
    expect(totals.tax).toBe(0);
    expect(totals.total).toBe(0);
  });

  it("rounds the final total to whole kyat for weighed goods, exposing the adjustment", () => {
    const totals = calculateCartTotals(
      [
        {
          lineId: "a",
          productId: "p-a",
          productName: "Weighed item",
          sku: "W",
          counterId: "food",
          unitPrice: 3333,
          quantity: 0.5
        }
      ],
      0,
      0
    );

    expect(totals.subtotal).toBe(1666.5);
    expect(totals.total).toBe(1667);
    expect(totals.roundingAdjustment).toBe(0.5);
    expect(totals.subtotal - totals.discount + totals.tax + totals.roundingAdjustment).toBe(totals.total);
  });

  it("rounds down below half a kyat and keeps discount/tax untouched", () => {
    const totals = calculateCartTotals(
      [
        {
          lineId: "a",
          productId: "p-a",
          productName: "A",
          sku: "A",
          counterId: "food",
          unitPrice: 1000,
          quantity: 1
        }
      ],
      0.4,
      0.05
    );

    // taxable 999.6, tax rounds to 50, unrounded total 1049.6 -> 1050.
    expect(totals.discount).toBe(0.4);
    expect(totals.tax).toBe(50);
    expect(totals.total).toBe(1050);
    expect(totals.roundingAdjustment).toBe(0.4);
    expect(Number.isInteger(totals.total)).toBe(true);
  });

  it("always produces a whole-kyat total with |adjustment| <= 0.5", () => {
    for (const unitPrice of [1, 99.99, 333.33, 1234.56, 9999.99]) {
      for (const quantity of [1, 0.333, 2.5]) {
        const totals = calculateCartTotals(
          [{ lineId: "a", productId: "p-a", productName: "A", sku: "A", counterId: "food", unitPrice, quantity }],
          10.25,
          0.05
        );
        expect(Number.isInteger(totals.total)).toBe(true);
        expect(Math.abs(totals.roundingAdjustment)).toBeLessThanOrEqual(0.5);
      }
    }
  });
});

describe("shop presets", () => {
  it("includes the requested general POS modules", () => {
    expect(POS_MODULES).toEqual(
      expect.arrayContaining([
        "manual_sales",
        "camera_scan",
        "hardware_scan",
        "companion_scanner",
        "batch_expiry",
        "serial_warranty",
        "counters",
        "browser_print",
        "escpos_print"
      ])
    );
  });

  it("ships presets for the target retail markets", () => {
    const presetIds = shopPresets.map((preset) => preset.id);
    expect(presetIds).toEqual(
      expect.arrayContaining([
        "general-retail",
        "clothes",
        "mini-mart",
        "car-accessories",
        "pharmacy",
        "cosmetics",
        "electronics",
        "custom"
      ])
    );
  });

  it("default preset uses the supported simple-stock model", () => {
    expect(defaultPreset.trackingDefaults).toEqual(["simple"]);
  });
});

describe("POS store behavior", () => {
  beforeEach(() => {
    usePOSStore.setState({
      products: demoProducts,
      cart: [],
      discount: 0,
      taxRate: 0,
      selectedPresetId: defaultPreset.id,
      enabledModules: defaultPreset.modules,
      counters: defaultPreset.counters,
      inventoryMovements: [],
      salesLedger: [],
      tenantInventory: {},
      clients: [],
      activeClientId: "",
      branches: [],
      activeBranchId: "",
      activeCounterId: "all",
      search: "",
      forceOffline: false,
      storeName: "NexaMint POS",
      cashierName: "Cashier 01",
      isUnlocked: false,
      sessionRole: "client",
      demoAdminPin: ""
    });
  });

  it("owner admin can create a client and apply that client's modules", () => {
    const client = usePOSStore.getState().createClient({
      businessName: "New Clothes Shop",
      ownerName: "Owner",
      ownerEmail: "owner@clothes.test",
      plan: "starter",
      presetId: "clothes",
      modules: ["manual_sales", "variants", "browser_print"],
      monthlyPrice: 70000,
      setupFee: 150000,
      trialDays: 30,
      cashierPin: "7777",
      notes: "Needs manual sales and receipts."
    });

    expect(usePOSStore.getState().clients[0].businessName).toBe("New Clothes Shop");
    expect(usePOSStore.getState().activeClientId).toBe(client.id);
    // variants became a sellable module in U4b, so it is kept now.
    expect(usePOSStore.getState().enabledModules).toEqual(["manual_sales", "variants", "browser_print"]);
  });

  it("owner admin PIN unlock fails closed until demo data is seeded", () => {
    // No hardcoded admin PIN exists in the store: without demo seeding
    // (production / setup-error builds) every PIN is rejected.
    expect(usePOSStore.getState().unlockAdmin("test-admin-pin")).toBe(false);
    expect(usePOSStore.getState().unlockAdmin("")).toBe(false);
    expect(usePOSStore.getState().sessionRole).not.toBe("super_admin");

    usePOSStore.getState().seedDemoData([], [], "test-admin-pin");
    expect(usePOSStore.getState().unlockAdmin("wrong-pin")).toBe(false);
    expect(usePOSStore.getState().unlockAdmin("test-admin-pin")).toBe(true);
    expect(usePOSStore.getState().sessionRole).toBe("super_admin");
    expect(usePOSStore.getState().isUnlocked).toBe(true);
  });

  it("seeds demo clients and products only through seedDemoData", () => {
    expect(usePOSStore.getState().clients).toEqual([]);
    const demoClient = usePOSStore.getState().createClient({
      businessName: "Seeded Demo Shop",
      ownerName: "Demo Owner",
      ownerEmail: "demo@seeded.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 150000,
      trialDays: 30,
      cashierPin: "test-cashier-pin",
      notes: ""
    });
    usePOSStore.setState({ clients: [], activeClientId: "", products: [], tenantInventory: {} });

    usePOSStore.getState().seedDemoData([demoClient], demoProducts, "test-admin-pin");

    const state = usePOSStore.getState();
    expect(state.clients.map((client) => client.id)).toEqual([demoClient.id]);
    expect(state.activeClientId).toBe(demoClient.id);
    expect(state.products.length).toBe(demoProducts.length);
    expect(state.unlockClientSession(demoClient.id, "")).toBe(false);
    expect(state.unlockClientSession(demoClient.id, "test-cashier-pin")).toBe(true);
  });

  it("can unlock owner admin from a verified Supabase admin session", () => {
    usePOSStore.getState().unlockAdminSession();

    expect(usePOSStore.getState().sessionRole).toBe("super_admin");
    expect(usePOSStore.getState().isUnlocked).toBe(true);
  });

  it("clears owner-only costs, activity, and account metadata when a terminal is locked", () => {
    const client = usePOSStore.getState().createClient({
      businessName: "Secure Shop",
      ownerName: "Owner",
      ownerEmail: "owner@secure.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "1234"
    });
    const product = usePOSStore.getState().createProduct({
      name: "Private-cost item",
      sku: "SECURE-001",
      counterId: defaultPreset.counters[0].id,
      category: "General",
      price: 1000,
      cost: 625,
      stock: 4,
      lowStockThreshold: 1,
      trackingModes: ["simple", "warranty"]
    });

    usePOSStore.setState({
      isUnlocked: true,
      sessionRole: "shop_owner",
      inventoryMovements: [
        {
          id: "movement-private",
          productId: product.id,
          productName: product.name,
          sku: product.sku,
          counterId: product.counterId,
          movementType: "receive",
          quantityChange: 4,
          quantityAfter: 4,
          unitCost: 625,
          createdAt: new Date().toISOString()
        }
      ],
      salesLedger: [
        {
          id: "ledger-private",
          productId: product.id,
          productName: product.name,
          sku: product.sku,
          counterId: product.counterId,
          quantity: 1,
          revenue: 1000,
          cost: 625,
          grossProfit: 375,
          createdAt: new Date().toISOString()
        }
      ]
    });

    usePOSStore.getState().lockTerminal();

    const lockedState = usePOSStore.getState();
    expect(lockedState.products.find((item) => item.id === product.id)?.cost).toBe(0);
    expect(lockedState.inventoryMovements).toEqual([]);
    expect(lockedState.salesLedger).toEqual([]);
    expect(lockedState.tenantInventory[client.id]?.products.find((item) => item.id === product.id)?.cost).toBe(0);
    expect(lockedState.tenantInventory[client.id]?.inventoryMovements).toEqual([]);
    expect(lockedState.tenantInventory[client.id]?.salesLedger).toEqual([]);
    expect(lockedState.clients).toHaveLength(1);
    expect(lockedState.clients[0]).toMatchObject({ ownerName: "", ownerEmail: "" });

    expect(usePOSStore.getState().unlockShopOwnerSession(client.id)).toBe(true);
    expect(usePOSStore.getState().products.find((item) => item.id === product.id)?.cost).toBe(0);
    expect(usePOSStore.getState().inventoryMovements).toEqual([]);
    expect(usePOSStore.getState().salesLedger).toEqual([]);

    // A real owner sign-in refreshes private data from the owner-scoped API.
    usePOSStore.getState().setProductsForActiveTenant([product], "owner");
    usePOSStore.getState().setActivityForActiveTenant({
      inventoryMovements: [
        {
          id: "movement-private-refreshed",
          productId: product.id,
          productName: product.name,
          sku: product.sku,
          counterId: product.counterId,
          movementType: "receive",
          quantityChange: 4,
          quantityAfter: 4,
          unitCost: 625,
          createdAt: new Date().toISOString()
        }
      ],
      salesLedger: [
        {
          id: "ledger-private-refreshed",
          productId: product.id,
          productName: product.name,
          sku: product.sku,
          counterId: product.counterId,
          quantity: 1,
          revenue: 1000,
          cost: 625,
          grossProfit: 375,
          createdAt: new Date().toISOString()
        }
      ]
    });
    expect(usePOSStore.getState().products.find((item) => item.id === product.id)?.cost).toBe(625);
    expect(usePOSStore.getState().inventoryMovements).toHaveLength(1);
    expect(usePOSStore.getState().salesLedger).toHaveLength(1);
  });

  it("keeps cashier sales free of owner cost and profit data until server sync", () => {
    const client = usePOSStore.getState().createClient({
      businessName: "Cashier-safe Shop",
      ownerName: "Owner",
      ownerEmail: "owner@cashier-safe.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "1234"
    });
    const product = usePOSStore.getState().createProduct({
      name: "Cashier-safe item",
      sku: "SAFE-001",
      counterId: defaultPreset.counters[0].id,
      category: "General",
      price: 1000,
      cost: 625,
      stock: 4,
      lowStockThreshold: 1,
      trackingModes: ["simple"]
    });

    usePOSStore.setState({ isUnlocked: true, sessionRole: "shop_owner" });
    usePOSStore.getState().lockTerminal();
    expect(usePOSStore.getState().unlockClientSession(client.id, "1234")).toBe(true);

    const cashierProduct = usePOSStore.getState().products.find((item) => item.id === product.id);
    expect(cashierProduct?.cost).toBe(0);
    usePOSStore.getState().addProductToCart(cashierProduct!);

    const entries = usePOSStore.getState().completeSale("2026-06-19T08:00:00.000Z", undefined, "cashier-sale");
    const cashierState = usePOSStore.getState();
    expect(entries[0]).toMatchObject({ cost: 0, grossProfit: 0 });
    expect(cashierState.products.find((item) => item.id === product.id)).toMatchObject({ stock: 3, cost: 0 });
    expect(cashierState.inventoryMovements).toEqual([]);
    expect(cashierState.salesLedger).toEqual([]);
    expect(cashierState.tenantInventory[client.id]?.products.find((item) => item.id === product.id)).toMatchObject({
      stock: 3,
      cost: 0
    });
    expect(cashierState.tenantInventory[client.id]?.salesLedger).toEqual([]);

    expect(usePOSStore.getState().unlockShopOwnerSession(client.id)).toBe(true);
    const ownerState = usePOSStore.getState();
    expect(ownerState.products.find((item) => item.id === product.id)).toMatchObject({ stock: 3, cost: 0 });
    expect(ownerState.salesLedger).toEqual([]);
  });

  it("merges provisioned clients without persisting a cashier PIN", () => {
    const localClient = usePOSStore.getState().createClient({
      businessName: "Remote Shop",
      ownerName: "Owner",
      ownerEmail: "owner@remote.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: ["manual_sales"],
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "8642"
    });

    usePOSStore.getState().mergeClients([
      {
        ...localClient,
        id: "platform-client-id",
        authUserId: "auth-user-id",
        storeId: "store-id",
        businessName: "Remote Shop Updated",
        modules: ["manual_sales", "camera_scan", "browser_print"],
        cashierPin: "1234",
        provisionStatus: "provisioned"
      }
    ]);

    const merged = usePOSStore.getState().clients[0];
    expect(merged.businessName).toBe("Remote Shop Updated");
    expect(merged.id).toBe("platform-client-id");
    expect(merged.authUserId).toBe("auth-user-id");
    expect(merged.storeId).toBe("store-id");
    expect(merged.cashierPin).toBe("");
    expect(merged.modules).toEqual(["manual_sales", "camera_scan", "browser_print"]);
  });

  it("replaces cached clients for an authenticated client session", () => {
    const firstClient = usePOSStore.getState().createClient({
      businessName: "First Shop",
      ownerName: "Owner",
      ownerEmail: "owner@first.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "1111"
    });
    const secondClient = usePOSStore.getState().createClient({
      businessName: "Second Shop",
      ownerName: "Owner",
      ownerEmail: "owner@second.test",
      plan: "starter",
      presetId: "mini-mart",
      modules: ["manual_sales", "browser_print"],
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "2222"
    });

    usePOSStore.getState().replaceClientsForSession([secondClient]);

    expect(usePOSStore.getState().clients).toHaveLength(1);
    expect(usePOSStore.getState().clients[0].id).toBe(secondClient.id);
    expect(usePOSStore.getState().clients.some((client) => client.id === firstClient.id)).toBe(false);
    expect(usePOSStore.getState().activeClientId).toBe(secondClient.id);
    expect(Object.keys(usePOSStore.getState().tenantInventory)).toEqual([secondClient.id]);
  });

  it("keeps product catalogs separated per client tenant", () => {
    const firstClient = usePOSStore.getState().createClient({
      businessName: "Tenant One",
      ownerName: "Owner",
      ownerEmail: "owner@tenant-one.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "1111"
    });
    const firstProduct = usePOSStore.getState().createProduct({
      name: "Tenant One Item",
      sku: "TENANT-ONE-001",
      counterId: defaultPreset.counters[0].id,
      category: "General",
      price: 1000,
      cost: 500,
      stock: 4,
      lowStockThreshold: 1,
      trackingModes: ["simple"]
    });

    const secondClient = usePOSStore.getState().createClient({
      businessName: "Tenant Two",
      ownerName: "Owner",
      ownerEmail: "owner@tenant-two.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "2222"
    });

    expect(usePOSStore.getState().activeClientId).toBe(secondClient.id);
    expect(usePOSStore.getState().products.some((product) => product.id === firstProduct.id)).toBe(false);

    usePOSStore.getState().setActiveClient(firstClient.id);
    expect(usePOSStore.getState().products.some((product) => product.id === firstProduct.id)).toBe(true);
  });

  it("fails closed between branches and tags branch stock activity", () => {
    const client = usePOSStore.getState().createClient({
      businessName: "Branch-safe Shop",
      ownerName: "Owner",
      ownerEmail: "owner@branch-safe.test",
      plan: "growth",
      presetId: defaultPreset.id,
      modules: [...defaultPreset.modules, "multi_branch"],
      monthlyPrice: 90000,
      setupFee: 200000,
      trialDays: 30,
      cashierPin: "1234"
    });
    const now = "2026-09-27T00:00:00.000Z";
    const mainBranch: Branch = {
      id: "branch-main",
      storeId: client.id,
      name: "Main branch",
      code: "MAIN",
      isActive: true,
      isDefault: true,
      createdAt: now,
      updatedAt: now
    };
    const secondBranch: Branch = {
      id: "branch-east",
      storeId: client.id,
      name: "East branch",
      code: "EAST",
      isActive: true,
      isDefault: false,
      createdAt: now,
      updatedAt: now
    };
    const foreignBranch: Branch = {
      id: "branch-foreign",
      storeId: "another-shop",
      name: "Another shop",
      isActive: true,
      isDefault: true,
      createdAt: now,
      updatedAt: now
    };

    usePOSStore.getState().setBranches([mainBranch, secondBranch, foreignBranch], mainBranch.id);
    usePOSStore.setState({ isUnlocked: true, sessionRole: "shop_owner" });

    const product = usePOSStore.getState().createProduct({
      name: "Branch item",
      sku: "BRANCH-001",
      counterId: defaultPreset.counters[0].id,
      category: "General",
      price: 3000,
      cost: 1200,
      stock: 3,
      lowStockThreshold: 1,
      trackingModes: ["simple"]
    });
    usePOSStore.getState().addProductToCart(product);
    const saleEntries = usePOSStore.getState().completeSale(now, undefined, "branch-sale");

    expect(product.branchId).toBe(mainBranch.id);
    expect(saleEntries[0]).toMatchObject({ branchId: mainBranch.id, transactionId: "branch-sale" });
    expect(usePOSStore.getState().inventoryMovements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ branchId: mainBranch.id, movementType: "receive" }),
        expect.objectContaining({ branchId: mainBranch.id, movementType: "sale" })
      ])
    );

    usePOSStore.getState().setActiveBranch(secondBranch.id);
    const eastState = usePOSStore.getState();
    expect(eastState.activeBranchId).toBe(secondBranch.id);
    expect(eastState.products).toEqual([]);
    expect(eastState.inventoryMovements).toEqual([]);
    expect(eastState.salesLedger).toEqual([]);
    expect(eastState.cart).toEqual([]);
    expect(eastState.discount).toBe(0);
    expect(eastState.branches.map((branch) => branch.id)).toEqual([mainBranch.id, secondBranch.id]);

    usePOSStore.getState().setActiveBranch(foreignBranch.id);
    expect(usePOSStore.getState().activeBranchId).toBe(secondBranch.id);
  });

  it("updates modules for the active client", () => {
    const client = usePOSStore.getState().createClient({
      businessName: "Mini Client",
      ownerName: "Owner",
      ownerEmail: "owner@mini.test",
      plan: "growth",
      presetId: "mini-mart",
      modules: ["manual_sales", "camera_scan"],
      monthlyPrice: 90000,
      setupFee: 200000,
      trialDays: 15,
      cashierPin: "4444"
    });

    usePOSStore.getState().updateClientModules(client.id, ["manual_sales", "camera_scan", "hardware_scan"]);

    expect(usePOSStore.getState().clients[0].modules).toEqual([
      "manual_sales",
      "camera_scan",
      "hardware_scan"
    ]);
    expect(usePOSStore.getState().enabledModules).toEqual(["manual_sales", "camera_scan", "hardware_scan"]);
  });

  it("creates products with opening stock movement", () => {
    const product = usePOSStore.getState().createProduct({
      name: "USB Cable",
      sku: "ACC-CBL-001",
      barcode: "1234567890",
      counterId: defaultPreset.counters[0].id,
      category: "Accessories",
      price: 5000,
      cost: 2800,
      stock: 20,
      lowStockThreshold: 5,
      trackingModes: ["simple"]
    });

    expect(product.name).toBe("USB Cable");
    expect(usePOSStore.getState().products[0].sku).toBe("ACC-CBL-001");
    expect(usePOSStore.getState().inventoryMovements[0]).toMatchObject({
      productId: product.id,
      quantityChange: 20,
      quantityAfter: 20,
      movementType: "receive"
    });
  });

  it("updates product catalog details without changing stock history", () => {
    const product = usePOSStore.getState().createProduct({
      name: "Original cable",
      sku: "CAB-001",
      barcode: "1234567890",
      counterId: defaultPreset.counters[0].id,
      category: "Accessories",
      price: 5000,
      cost: 2800,
      stock: 20,
      lowStockThreshold: 5,
      trackingModes: ["simple"]
    });
    const originalMovementCount = usePOSStore.getState().inventoryMovements.length;

    const updated = usePOSStore.getState().updateProduct(product.id, {
      name: "Revised cable",
      sku: "CAB-002",
      barcode: "0987654321",
      counterId: defaultPreset.counters[0].id,
      category: "Electronics",
      price: 5500,
      cost: 3000,
      lowStockThreshold: 3,
      trackingModes: ["simple", "warranty"],
      color: "#2563eb"
    });

    expect(updated).toMatchObject({
      id: product.id,
      name: "Revised cable",
      sku: "CAB-002",
      barcode: "0987654321",
      stock: 20,
      price: 5500,
      cost: 3000,
      trackingModes: ["simple", "warranty"]
    });
    expect(usePOSStore.getState().inventoryMovements).toHaveLength(originalMovementCount);
    expect(usePOSStore.getState().products.find((item) => item.id === product.id)?.stock).toBe(20);
  });

  it("does not update a product from another tenant catalog", () => {
    const firstClient = usePOSStore.getState().createClient({
      businessName: "Editable Tenant",
      ownerName: "Owner",
      ownerEmail: "owner@editable.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "1111"
    });
    const firstProduct = usePOSStore.getState().createProduct({
      name: "Tenant protected item",
      sku: "TENANT-PROTECTED",
      counterId: defaultPreset.counters[0].id,
      category: "General",
      price: 1000,
      cost: 500,
      stock: 2,
      lowStockThreshold: 1,
      trackingModes: ["simple"]
    });
    usePOSStore.getState().createClient({
      businessName: "Other Tenant",
      ownerName: "Owner",
      ownerEmail: "owner@other-tenant.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "2222"
    });

    expect(
      usePOSStore.getState().updateProduct(firstProduct.id, {
        name: "Should not update",
        sku: "WRONG-TENANT",
        counterId: defaultPreset.counters[0].id,
        category: "General",
        price: 1,
        cost: 0,
        lowStockThreshold: 0,
        trackingModes: ["simple"]
      })
    ).toBeUndefined();

    usePOSStore.getState().setActiveClient(firstClient.id);
    expect(usePOSStore.getState().products.find((item) => item.id === firstProduct.id)?.name).toBe("Tenant protected item");
  });

  it("adjusts stock and records movement history", () => {
    const product = usePOSStore.getState().createProduct({
      name: "Mouse",
      sku: "ELC-MOU-001",
      counterId: defaultPreset.counters[0].id,
      category: "Electronics",
      price: 12000,
      cost: 8000,
      stock: 10,
      lowStockThreshold: 2,
      trackingModes: ["simple"]
    });

    const movement = usePOSStore.getState().adjustStock(product.id, -3, "Damaged");
    expect(movement).toMatchObject({
      productId: product.id,
      quantityChange: -3,
      quantityAfter: 7,
      reason: "Damaged"
    });

    const updated = usePOSStore.getState().products.find((item) => item.id === product.id);
    expect(updated?.stock).toBe(7);
    expect(usePOSStore.getState().inventoryMovements[0]).toMatchObject({
      productId: product.id,
      quantityChange: -3,
      quantityAfter: 7,
      reason: "Damaged"
    });
  });

  it("receives stock at a weighted cost with an auditable supplier reference", () => {
    const product = usePOSStore.getState().createProduct({
      name: "Weighted-cost item",
      sku: "COST-001",
      counterId: defaultPreset.counters[0].id,
      category: "General",
      price: 3000,
      cost: 1000,
      stock: 10,
      lowStockThreshold: 2,
      trackingModes: ["simple"]
    });

    const movement = usePOSStore.getState().receiveStock(
      product.id,
      5,
      1600,
      "Supplier delivery",
      "INV-2026-001"
    );

    expect(movement).toMatchObject({
      productId: product.id,
      movementType: "receive",
      quantityChange: 5,
      quantityAfter: 15,
      unitCost: 1600,
      reference: "INV-2026-001"
    });
    expect(usePOSStore.getState().products.find((item) => item.id === product.id)).toMatchObject({
      stock: 15,
      cost: 1200
    });
  });

  it("posts a stock count only when the shelf quantity changed", () => {
    const product = usePOSStore.getState().createProduct({
      name: "Counted item",
      sku: "COUNT-001",
      counterId: defaultPreset.counters[0].id,
      category: "General",
      price: 3000,
      cost: 1000,
      stock: 10,
      lowStockThreshold: 2,
      trackingModes: ["simple"]
    });

    expect(usePOSStore.getState().countStock(product.id, 10, "Morning count")).toBeUndefined();

    expect(usePOSStore.getState().countStock(product.id, 7, "Morning count")).toMatchObject({
      movementType: "adjustment",
      quantityChange: -3,
      quantityAfter: 7,
      reason: "Morning count"
    });
  });

  it("blocks inactive and expired clients from opening", () => {
    const baseClient = usePOSStore.getState().createClient({
      businessName: "Trial Client",
      ownerName: "Owner",
      ownerEmail: "owner@trial.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "1234"
    });

    expect(canClientOpen(baseClient)).toBe(true);
    expect(canClientOpen({ ...baseClient, isActive: false })).toBe(false);
    expect(canClientOpen({ ...baseClient, trialEndsAt: "2020-01-01T00:00:00.000Z" })).toBe(false);
  });

  it("unlocks only with the cashier PIN", () => {
    usePOSStore.getState().createClient({
      businessName: "PIN Client",
      ownerName: "Owner",
      ownerEmail: "owner@pin.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "1234"
    });

    expect(usePOSStore.getState().unlockWithPin("0000")).toBe(false);
    expect(usePOSStore.getState().isUnlocked).toBe(false);

    expect(usePOSStore.getState().unlockWithPin("1234")).toBe(true);
    expect(usePOSStore.getState().isUnlocked).toBe(true);
  });

  it("unlocks a client session only for the loaded client id", () => {
    const firstClient = usePOSStore.getState().createClient({
      businessName: "Loaded Client",
      ownerName: "Owner",
      ownerEmail: "owner@loaded.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "2468"
    });
    const secondClient = usePOSStore.getState().createClient({
      businessName: "Other Client",
      ownerName: "Owner",
      ownerEmail: "owner@other.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "1357"
    });

    expect(usePOSStore.getState().unlockClientSession(firstClient.id, secondClient.cashierPin)).toBe(false);
    expect(usePOSStore.getState().isUnlocked).toBe(false);

    expect(usePOSStore.getState().unlockClientSession(firstClient.id, "2468")).toBe(true);
    expect(usePOSStore.getState().activeClientId).toBe(firstClient.id);
    expect(usePOSStore.getState().sessionRole).toBe("client");
  });

  it("requires a verified Supabase PIN for provisioned clients", () => {
    const localClient = usePOSStore.getState().createClient({
      businessName: "Provisioned Client",
      ownerName: "Owner",
      ownerEmail: "owner@provisioned.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "2468"
    });

    usePOSStore.getState().updateClientProvisioning(localClient.id, {
      storeId: "store-id",
      authUserId: "auth-user-id",
      provisionStatus: "provisioned",
      provisionError: undefined
    });

    expect(usePOSStore.getState().unlockClientSession(localClient.id, "2468")).toBe(false);
    expect(usePOSStore.getState().isUnlocked).toBe(false);

    expect(usePOSStore.getState().unlockVerifiedClientSession(localClient.id)).toBe(true);
    expect(usePOSStore.getState().sessionRole).toBe("client");
  });

  it("opens a verified owner's management workspace with the shop-owner role", () => {
    const client = usePOSStore.getState().createClient({
      businessName: "Owner Workspace",
      ownerName: "Owner",
      ownerEmail: "owner@workspace.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "2468"
    });

    expect(usePOSStore.getState().unlockShopOwnerSession(client.id)).toBe(true);
    expect(usePOSStore.getState().sessionRole).toBe("shop_owner");
  });

  it("adds scanned barcode products to the cart", () => {
    const product = usePOSStore.getState().addByScannedCode("8850001000010");

    expect(product?.name).toBe("Cotton T-Shirt");
    expect(usePOSStore.getState().cart).toHaveLength(1);
    expect(usePOSStore.getState().cart[0].productName).toBe("Cotton T-Shirt");
  });

  it("normalizes scanner control characters before product lookup", () => {
    const product = usePOSStore.getState().addByScannedCode("\u00028850001000010\r");

    expect(product?.name).toBe("Cotton T-Shirt");
    expect(usePOSStore.getState().cart[0].productName).toBe("Cotton T-Shirt");
  });

  it("matches UPC-A products when a camera decoder returns EAN-13 with a leading zero", () => {
    const product = usePOSStore.getState().createProduct({
      name: "UPC Test Item",
      sku: "UPC-TEST-001",
      barcode: "012345678905",
      counterId: defaultPreset.counters[0].id,
      category: "General",
      price: 2500,
      cost: 1200,
      stock: 3,
      lowStockThreshold: 1,
      trackingModes: ["simple"]
    });

    const scanned = usePOSStore.getState().addByScannedCode("0012345678905");

    expect(scanned?.id).toBe(product.id);
    expect(usePOSStore.getState().cart[0].productName).toBe("UPC Test Item");
  });

  it("does not resolve legacy variant codes when variants are not issued", () => {
    const product = usePOSStore.getState().addByScannedCode("CLO-TS-L-NVY");

    expect(product).toBeUndefined();
    expect(usePOSStore.getState().cart).toEqual([]);
  });

  it("completes a sale by reducing stock and calculating gross profit", () => {
    const product = usePOSStore.getState().createProduct({
      name: "Profit Item",
      sku: "PRO-001",
      counterId: defaultPreset.counters[0].id,
      category: "General",
      price: 10000,
      cost: 6500,
      stock: 5,
      lowStockThreshold: 1,
      trackingModes: ["simple"]
    });

    usePOSStore.setState({ isUnlocked: true, sessionRole: "shop_owner" });
    usePOSStore.getState().addProductToCart(product);
    usePOSStore.getState().updateQuantity(`${product.id}:base`, 2);
    const entries = usePOSStore.getState().completeSale("2026-06-19T08:00:00.000Z");

    expect(usePOSStore.getState().products.find((item) => item.id === product.id)?.stock).toBe(3);
    expect(entries[0]).toMatchObject({
      productId: product.id,
      quantity: 2,
      revenue: 20000,
      cost: 13000,
      grossProfit: 7000
    });
    expect(usePOSStore.getState().salesLedger[0].grossProfit).toBe(7000);
    expect(usePOSStore.getState().inventoryMovements[0]).toMatchObject({
      movementType: "sale",
      quantityChange: -2,
      quantityAfter: 3
    });
  });

  it("records gross profit after the sale discount is applied", () => {
    const product = usePOSStore.getState().createProduct({
      name: "Discounted Item",
      sku: "DISC-001",
      counterId: defaultPreset.counters[0].id,
      category: "General",
      price: 1000,
      cost: 600,
      stock: 4,
      lowStockThreshold: 1,
      trackingModes: ["simple"]
    });

    usePOSStore.setState({ isUnlocked: true, sessionRole: "shop_owner" });
    usePOSStore.getState().addProductToCart(product);
    usePOSStore.getState().updateQuantity(`${product.id}:base`, 2);
    const entries = usePOSStore.getState().completeSale(
      "2026-06-19T08:00:00.000Z",
      undefined,
      "discounted-sale",
      300
    );

    expect(entries[0]).toMatchObject({
      revenue: 1700,
      cost: 1200,
      grossProfit: 500
    });
    expect(usePOSStore.getState().salesLedger[0]).toMatchObject({
      revenue: 1700,
      cost: 1200,
      grossProfit: 500
    });
  });

  it("rejects a checkout snapshot when stock changed after the cart was prepared", () => {
    const product = usePOSStore.getState().createProduct({
      name: "Last Unit",
      sku: "LAST-001",
      counterId: defaultPreset.counters[0].id,
      category: "General",
      price: 2000,
      cost: 900,
      stock: 1,
      lowStockThreshold: 1,
      trackingModes: ["simple"]
    });

    usePOSStore.getState().addProductToCart(product);
    const checkoutSnapshot = usePOSStore.getState().cart.map((item) => ({ ...item }));
    expect(usePOSStore.getState().adjustStock(product.id, -1, "Damaged before payment")).toBeDefined();

    expect(usePOSStore.getState().completeSale(undefined, checkoutSnapshot, "retry-safe-id")).toEqual([]);
    expect(usePOSStore.getState().products.find((item) => item.id === product.id)?.stock).toBe(0);
    expect(usePOSStore.getState().salesLedger).toHaveLength(0);
  });
});

describe("cart persistence across power cut (Batch S3)", () => {
  const line = {
    lineId: "l1",
    productId: "p1",
    productName: "Rice",
    sku: "RICE",
    counterId: "food",
    unitPrice: 1000,
    unitCost: 700,
    quantity: 2,
    roundNumber: 3
  };

  it("persists walk-in lines without unitCost", () => {
    const persisted = persistableCart([line], "");
    expect(persisted).toHaveLength(1);
    expect(persisted[0].unitCost).toBeUndefined();
    expect(persisted[0].quantity).toBe(2);
  });

  it("never persists a held-order cart (the held order is the record)", () => {
    expect(persistableCart([line], "order-1")).toEqual([]);
  });

  it("restores valid lines, drops corrupt ones, resets round", () => {
    const restored = restoredCart([line, { lineId: 9 }, null, { ...line, quantity: 0 }, { ...line, unitPrice: -5 }]);
    expect(restored).toHaveLength(1);
    expect(restored[0].roundNumber).toBe(1);
    expect(restored[0].unitCost).toBeUndefined();
  });

  it("restores nothing from non-array storage", () => {
    expect(restoredCart(undefined)).toEqual([]);
    expect(restoredCart("cart")).toEqual([]);
  });
});

describe("cart survives lock (U2)", () => {
  const makeClient = () =>
    usePOSStore.getState().createClient({
      businessName: "Lock Shop",
      ownerName: "Owner",
      ownerEmail: "owner@lock.test",
      plan: "starter",
      presetId: defaultPreset.id,
      modules: defaultPreset.modules,
      monthlyPrice: 70000,
      setupFee: 100000,
      trialDays: 30,
      cashierPin: "1234"
    });
  const line = {
    lineId: "l1",
    productId: "p1",
    productName: "Rice",
    sku: "RICE",
    counterId: "food",
    unitPrice: 1000,
    unitCost: 700,
    quantity: 2,
    roundNumber: 1
  };

  it("hides the cart while locked and restores it for the same cashier only", () => {
    const client = makeClient();
    usePOSStore.setState({
      isUnlocked: true,
      sessionRole: "client",
      cart: [line],
      cartOwnerKey: "cashier:member-1",
      discount: 500
    });
    usePOSStore.getState().lockTerminal();
    const locked = usePOSStore.getState();
    expect(locked.isUnlocked).toBe(false);
    expect(locked.cart).toEqual([]);
    expect(locked.discount).toBe(0);
    expect(locked.lockedCart?.items).toHaveLength(1);
    expect(locked.lockedCart?.items[0].unitCost).toBeUndefined();

    // Owner visit: cart stays hidden, not destroyed, owner starts empty.
    expect(usePOSStore.getState().unlockShopOwnerSession(client.id)).toBe(true);
    expect(usePOSStore.getState().cart).toEqual([]);
    expect(usePOSStore.getState().lockedCart?.items).toHaveLength(1);
    usePOSStore.getState().lockTerminal();

    // Same cashier: the sale comes back, discount does not.
    expect(usePOSStore.getState().unlockVerifiedClientSession(client.id, "member-1")).toBe(true);
    expect(usePOSStore.getState().cart).toHaveLength(1);
    expect(usePOSStore.getState().cart[0].quantity).toBe(2);
    expect(usePOSStore.getState().discount).toBe(0);
    expect(usePOSStore.getState().lockedCart).toBeNull();
  });

  it("clears the hidden cart for a different cashier and on logout", () => {
    const client = makeClient();
    usePOSStore.setState({ isUnlocked: true, sessionRole: "client", cart: [line], cartOwnerKey: "cashier:member-1" });
    usePOSStore.getState().lockTerminal();
    expect(usePOSStore.getState().unlockVerifiedClientSession(client.id, "member-2")).toBe(true);
    expect(usePOSStore.getState().cart).toEqual([]);
    expect(usePOSStore.getState().lockedCart).toBeNull();

    usePOSStore.setState({ cart: [line], cartOwnerKey: "cashier:member-2" });
    usePOSStore.getState().lockTerminal({ clearLockedCart: true });
    expect(usePOSStore.getState().lockedCart).toBeNull();
    expect(usePOSStore.getState().cart).toEqual([]);
  });

  it("expires a hidden cart after 12 hours", () => {
    const client = makeClient();
    usePOSStore.setState({
      lockedCart: {
        items: [{ ...line, unitCost: undefined }],
        ownerKey: "cashier:member-1",
        savedAt: new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString(),
        activeOrderId: "",
        activeOrderRound: 1
      }
    });
    expect(usePOSStore.getState().unlockVerifiedClientSession(client.id, "member-1")).toBe(true);
    expect(usePOSStore.getState().cart).toEqual([]);
    expect(usePOSStore.getState().lockedCart).toBeNull();
  });

  it("keeps decimal quantities at 3dp and voids discount approval when raised past the approved max", () => {
    makeClient();
    const product = usePOSStore.getState().createProduct({
      name: "Rice by kg",
      sku: "RICE-KG",
      counterId: defaultPreset.counters[0].id,
      category: "General",
      price: 4000,
      cost: 3000,
      stock: 50,
      lowStockThreshold: 5,
      trackingModes: ["simple"],
      unitLabel: "kg"
    });
    usePOSStore.getState().addProductToCart(product);
    const lineId = usePOSStore.getState().cart[0].lineId;
    usePOSStore.getState().updateQuantity(lineId, 0.35);
    expect(usePOSStore.getState().cart[0].quantity).toBe(0.35);
    usePOSStore.getState().updateQuantity(lineId, 0.1 + 0.2);
    expect(usePOSStore.getState().cart[0].quantity).toBe(0.3);

    usePOSStore.getState().setDiscountApproval({
      token: "approval-token",
      managerName: "Manager",
      maxDiscount: 500,
      expiresAt: new Date(Date.now() + 60000).toISOString()
    });
    usePOSStore.getState().setDiscount(400);
    expect(usePOSStore.getState().discountApproval?.maxDiscount).toBe(500);
    usePOSStore.getState().setDiscount(600);
    expect(usePOSStore.getState().discountApproval).toBeNull();
  });
});

describe("expiry guard (U3)", () => {
  const base = {
    id: "milk", name: "Milk", sku: "MILK", counterId: "general", category: "Drinks",
    price: 2000, cost: 1500, lowStockThreshold: 2, trackingModes: ["expiry"] as const,
    color: "#000"
  };
  beforeEach(() => {
    usePOSStore.setState({ cart: [], expiryOverrideProductIds: [], discount: 0 });
  });

  it("blocks expired-only stock and allows manager override", () => {
    const product = { ...base, stock: 3, trackingModes: ["expiry"] as never,
      lots: [{ id: "old", quantity: 3, expiryDate: "2020-01-01", batchNumber: "B1" }] };
    usePOSStore.setState({ products: [product] });
    usePOSStore.getState().addProductToCart(product);
    expect(usePOSStore.getState().cart).toHaveLength(0);
    usePOSStore.getState().approveExpiredSale("milk");
    usePOSStore.getState().addProductToCart(product);
    expect(usePOSStore.getState().cart).toHaveLength(1);
    expect(usePOSStore.getState().cart[0].batchNumber).toBe("B1");
  });

  it("sells fresh lots FEFO and depletes earliest first", () => {
    const product = { ...base, stock: 5, trackingModes: ["expiry"] as never,
      lots: [
        { id: "later", quantity: 3, expiryDate: "2999-02-01", batchNumber: "L2" },
        { id: "sooner", quantity: 2, expiryDate: "2999-01-01", batchNumber: "L1" }
      ] };
    usePOSStore.setState({ products: [product] });
    usePOSStore.getState().addProductToCart(product);
    expect(usePOSStore.getState().cart[0].batchNumber).toBe("L1");
    const entries = usePOSStore.getState().completeSale(new Date().toISOString(), usePOSStore.getState().cart, "tx-1", 0);
    expect(entries).toHaveLength(1);
    const after = usePOSStore.getState().products[0];
    expect(after.lots?.find((lot) => lot.id === "sooner")?.quantity).toBe(1);
    expect(after.lots?.find((lot) => lot.id === "later")?.quantity).toBe(3);
  });

  it("receiveStock captures a lot with expiry and batch", () => {
    const product = { ...base, stock: 0, trackingModes: ["expiry"] as never, lots: undefined };
    usePOSStore.setState({ products: [product] });
    const movement = usePOSStore.getState().receiveStock(
      "milk", 10, 1400, "Supplier delivery", "INV-1", undefined, undefined,
      { expiryDate: "2999-01-01", batchNumber: "B9" }
    );
    expect(movement?.expiryDate).toBe("2999-01-01");
    expect(movement?.batchNumber).toBe("B9");
    expect(usePOSStore.getState().products[0].lots?.[0]).toMatchObject({ quantity: 10, batchNumber: "B9" });
  });
});
