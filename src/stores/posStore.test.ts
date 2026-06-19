import { beforeEach, describe, expect, it } from "vitest";
import { demoProducts } from "../data/demoProducts";
import { defaultPreset, shopPresets } from "../data/presets";
import { POS_MODULES } from "../types/pos";
import { calculateCartTotals, canClientOpen, usePOSStore } from "./posStore";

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

  it("default preset supports all advanced tracking modes", () => {
    expect(defaultPreset.trackingDefaults).toEqual(
      expect.arrayContaining(["simple", "variant", "batch", "expiry", "serial", "warranty"])
    );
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
      activeCounterId: "all",
      isUnlocked: false,
      sessionRole: "client"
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
      notes: "Needs manual and variants."
    });

    expect(usePOSStore.getState().clients[0].businessName).toBe("New Clothes Shop");
    expect(usePOSStore.getState().activeClientId).toBe(client.id);
    expect(usePOSStore.getState().enabledModules).toEqual(["manual_sales", "variants", "browser_print"]);
  });

  it("owner admin unlock uses the super admin role", () => {
    expect(usePOSStore.getState().unlockAdmin("1111")).toBe(false);
    expect(usePOSStore.getState().sessionRole).not.toBe("super_admin");

    expect(usePOSStore.getState().unlockAdmin("9999")).toBe(true);
    expect(usePOSStore.getState().sessionRole).toBe("super_admin");
    expect(usePOSStore.getState().isUnlocked).toBe(true);
  });

  it("can unlock owner admin from a verified Supabase admin session", () => {
    usePOSStore.getState().unlockAdminSession();

    expect(usePOSStore.getState().sessionRole).toBe("super_admin");
    expect(usePOSStore.getState().isUnlocked).toBe(true);
  });

  it("merges provisioned clients from Supabase and preserves local cashier PIN", () => {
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
    expect(merged.cashierPin).toBe("8642");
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

    usePOSStore.getState().updateClientModules(client.id, ["manual_sales", "camera_scan", "batch_expiry"]);

    expect(usePOSStore.getState().clients[0].modules).toEqual([
      "manual_sales",
      "camera_scan",
      "batch_expiry"
    ]);
    expect(usePOSStore.getState().enabledModules).toEqual(["manual_sales", "camera_scan", "batch_expiry"]);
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

  it("adds scanned variant SKUs with variant pricing", () => {
    const product = usePOSStore.getState().addByScannedCode("CLO-TS-L-NVY");
    const line = usePOSStore.getState().cart[0];

    expect(product?.name).toBe("Cotton T-Shirt");
    expect(line.variantLabel).toBe("Size L / Navy");
    expect(line.unitPrice).toBe(19500);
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
});
