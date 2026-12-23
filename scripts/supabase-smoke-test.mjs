import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomInt, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

function parseEnvFile(filePath) {
  if (!existsSync(filePath)) {
    return {};
  }

  return readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .reduce((values, line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) {
        return values;
      }

      const [key, ...rawParts] = trimmed.split("=");
      const rawValue = rawParts.join("=").trim();
      values[key.trim()] = rawValue.replace(/^['"]|['"]$/g, "");
      return values;
    }, {});
}

function loadEnv() {
  const dotEnv = parseEnvFile(resolve(process.cwd(), ".env"));
  const dotEnvLocal = parseEnvFile(resolve(process.cwd(), ".env.local"));
  return {
    ...dotEnv,
    ...dotEnvLocal,
    ...process.env
  };
}

function requireValue(env, key) {
  const value = env[key];
  if (!value) {
    throw new Error(`${key} is required`);
  }
  return value;
}

async function runStep(label, fn) {
  process.stdout.write(`- ${label}... `);
  const result = await fn();
  console.log("ok");
  return result;
}

async function main() {
  const env = loadEnv();
  const supabaseUrl = requireValue(env, "VITE_SUPABASE_URL");
  const publishableKey = requireValue(env, "VITE_SUPABASE_PUBLISHABLE_KEY");
  const supabase = createClient(supabaseUrl, publishableKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  });

  console.log("General POS Supabase smoke test");

  await runStep("shop presets are exposed through RLS", async () => {
    const { data, error } = await supabase.from("shop_presets").select("id, name").limit(3);
    if (error) {
      throw error;
    }
    if (!data?.length) {
      throw new Error("No shop presets returned. Check migration seed data.");
    }
    return data;
  });

  const adminEmail = env.SUPABASE_SMOKE_ADMIN_EMAIL;
  const adminPassword = env.SUPABASE_SMOKE_ADMIN_PASSWORD;
  if (!adminEmail || !adminPassword) {
    console.log("- admin/provisioning steps skipped; set SUPABASE_SMOKE_ADMIN_EMAIL and SUPABASE_SMOKE_ADMIN_PASSWORD");
    return;
  }

  const adminClient = createClient(supabaseUrl, publishableKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  });

  await runStep("super admin can sign in", async () => {
    const {
      data: { user },
      error
    } = await adminClient.auth.signInWithPassword({
      email: adminEmail,
      password: adminPassword
    });

    if (error) {
      throw error;
    }
    if (user?.app_metadata?.role !== "super_admin") {
      throw new Error("Signed-in admin is missing app_metadata.role = super_admin");
    }
  });

  await runStep("super admin can read platform clients", async () => {
    const { error } = await adminClient.from("platform_clients").select("id").limit(1);
    if (error) {
      throw error;
    }
  });

  if (env.SUPABASE_SMOKE_CREATE_CLIENT !== "true") {
    console.log("- client provisioning and sale sync skipped; set SUPABASE_SMOKE_CREATE_CLIENT=true to run them");
    return;
  }

  const ownerEmail = env.SUPABASE_SMOKE_CLIENT_EMAIL || `general-pos-smoke+${Date.now()}@example.com`;
  const ownerPassword = env.SUPABASE_SMOKE_CLIENT_PASSWORD || `Smoke-${randomUUID()}-Pos`;
  // Security audit: never provision a production smoke shop with
  // repo-known PINs. Random 6-digit PINs per run (weak patterns are
  // rejected server-side, so retry until the shape is non-trivial).
  const randomPin = () => {
    for (;;) {
      const pin = String(randomInt(100000, 1000000));
      const digits = pin.split("").map(Number);
      const sequential = digits.every((d, i) => i === 0 || d === digits[i - 1] + 1);
      const repeated = new Set(digits).size <= 2;
      if (!sequential && !repeated) return pin;
    }
  };
  const smokeCashierPin = randomPin();
  let smokeManagerPin = randomPin();
  while (smokeManagerPin === smokeCashierPin) smokeManagerPin = randomPin();
  let provisionedClient;

  await runStep("owner admin can provision a client", async () => {
    const { data, error } = await adminClient.functions.invoke("create-platform-client", {
      body: {
        businessName: `General POS Smoke ${new Date().toISOString()}`,
        ownerName: "Smoke Owner",
        ownerEmail,
        ownerPassword,
        plan: "starter",
        presetId: "general-retail",
        modules: ["manual_sales", "camera_scan", "hardware_scan", "counters", "multi_branch", "browser_print"],
        monthlyPrice: 0,
        setupFee: 0,
        trialDays: 7,
        cashierPin: smokeCashierPin,
        notes: "Created by scripts/supabase-smoke-test.mjs"
      }
    });

    if (error) {
      throw error;
    }
    if (!data?.client?.storeId) {
      throw new Error("Provisioning did not return a client with storeId");
    }
    provisionedClient = data.client;
  });

  const ownerClient = createClient(supabaseUrl, publishableKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  });
  const terminalClient = createClient(supabaseUrl, publishableKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  });
  let productId;
  let productSku;
  let productCounterId;
  let customCounterId;
  let mainBranchId;
  let secondaryBranchId;
  let terminalDeviceToken;
  let terminalSessionToken;
  let cashierShiftId;
  let saleTransactionId;
  let saleReceiptNumber;

  await runStep("provisioned client owner can sign in without exposing the cashier PIN", async () => {
    const {
      data: { user },
      error: signInError
    } = await ownerClient.auth.signInWithPassword({
      email: ownerEmail,
      password: ownerPassword
    });

    if (signInError) {
      throw signInError;
    }

    const { data: profileRows, error } = await ownerClient.rpc("get_current_platform_client");

    if (error) {
      throw error;
    }

    const data = Array.isArray(profileRows) ? profileRows[0] : profileRows;
    if (data?.store_id !== provisionedClient.storeId) {
      throw new Error("Provisioned client profile does not match the expected shop");
    }
    if ("cashier_pin" in data || "cashier_pin_hash" in data) {
      throw new Error("The secured client profile exposed a cashier PIN field");
    }

    const { error: rawPinError } = await ownerClient
      .from("platform_clients")
      .select("cashier_pin")
      .eq("auth_user_id", user.id)
      .maybeSingle();
    if (!rawPinError) {
      throw new Error("Client owner was able to read a raw cashier PIN column");
    }
  });

  await runStep("licensed shop owner can create and inspect isolated branches", async () => {
    const { data: initialRows, error: initialError } = await ownerClient.rpc("list_store_branches", {
      target_store_id: provisionedClient.storeId
    });
    if (initialError) {
      throw initialError;
    }

    const initialBranches = initialRows ?? [];
    const mainBranch = initialBranches.find((branch) => branch.is_default && branch.is_active);
    if (!mainBranch?.id) {
      throw new Error("Provisioned shop is missing its active Main branch");
    }
    mainBranchId = mainBranch.id;

    const { data: createdRows, error: createError } = await ownerClient.rpc("save_store_branch", {
      target_store_id: provisionedClient.storeId,
      target_branch_id: null,
      branch_name: "Smoke second branch",
      branch_code: "SMOKE2",
      branch_address: "Smoke branch address",
      branch_phone: "09123456789",
      branch_is_active: true
    });
    const createdBranch = Array.isArray(createdRows) ? createdRows[0] : createdRows;
    if (createError || !createdBranch?.id || createdBranch.is_default) {
      throw createError ?? new Error("Licensed shop owner could not create a second branch");
    }
    secondaryBranchId = createdBranch.id;

    const { data: refreshedRows, error: refreshedError } = await ownerClient.rpc("list_store_branches", {
      target_store_id: provisionedClient.storeId
    });
    if (
      refreshedError ||
      !refreshedRows?.some((branch) => branch.id === mainBranchId && branch.is_default) ||
      !refreshedRows?.some((branch) => branch.id === secondaryBranchId && !branch.is_default)
    ) {
      throw refreshedError ?? new Error("Branch list did not retain the Main and secondary branches");
    }
  });

  await runStep("client owner cannot grant their own modules", async () => {
    const { error } = await ownerClient
      .from("store_modules")
      .insert({
        store_id: provisionedClient.storeId,
        module_key: "reports",
        is_enabled: true
      })
      .select("id")
      .single();

    if (!error) {
      throw new Error("Client owner was able to insert store_modules. RLS is too permissive.");
    }
  });

  await runStep("store configuration rejects direct writes and validates owner counter changes", async () => {
    const { data: directStoreWrite, error: directStoreError } = await ownerClient
      .from("stores")
      .update({ name: "Tampered Smoke Store" })
      .eq("id", provisionedClient.storeId)
      .select("id")
      .maybeSingle();
    if (directStoreWrite || !directStoreError) {
      throw new Error("Shop owner was able to write the stores table directly");
    }

    const attemptedCounterId = randomUUID();
    const { data: directCounterWrite, error: directCounterError } = await ownerClient
      .from("counters")
      .insert({
        id: attemptedCounterId,
        store_id: provisionedClient.storeId,
        name: "Tampered Counter",
        accent: "#0f766e"
      })
      .select("id")
      .maybeSingle();
    if (directCounterWrite || !directCounterError) {
      throw new Error("Shop owner was able to write the counters table directly");
    }

    const { data, error } = await ownerClient.rpc("save_store_counter", {
      target_store_id: provisionedClient.storeId,
      target_counter_id: attemptedCounterId,
      counter_name: "Smoke Custom Counter",
      counter_accent: "#2563EB"
    });
    const counter = Array.isArray(data) ? data[0] : data;
    if (
      error ||
      counter?.id !== attemptedCounterId ||
      counter?.name !== "Smoke Custom Counter" ||
      counter?.accent !== "#2563eb"
    ) {
      throw error ?? new Error("Owner counter RPC did not save the validated counter");
    }
    customCounterId = counter.id;

    const { error: invalidCounterError } = await ownerClient.rpc("save_store_counter", {
      target_store_id: provisionedClient.storeId,
      target_counter_id: randomUUID(),
      counter_name: "Invalid Color",
      counter_accent: "orange"
    });
    if (!invalidCounterError?.message.includes("six-digit hex")) {
      throw new Error("Counter RPC accepted an invalid accent value");
    }
  });

  await runStep("super admin can grant modules to a provisioned client", async () => {
    const nextModules = Array.from(new Set([...(provisionedClient.modules ?? []), "reports"]));
    const { error: clientError } = await adminClient
      .from("platform_clients")
      .update({ modules: nextModules })
      .eq("id", provisionedClient.id)
      .select("id")
      .single();

    if (clientError) {
      throw clientError;
    }

    const { error: moduleError } = await adminClient
      .from("store_modules")
      .insert({
        store_id: provisionedClient.storeId,
        module_key: "reports",
        is_enabled: true
      })
      .select("id")
      .single();

    if (moduleError) {
      throw moduleError;
    }
  });

  await runStep("client owner can create stock through the guarded product RPC", async () => {
    productId = randomUUID();
    productSku = `SMOKE-${Date.now()}`;
    const { data: counters, error: countersError } = await ownerClient
      .from("counters")
      .select("id")
      .eq("store_id", provisionedClient.storeId)
      .eq("is_active", true)
      .limit(1);

    if (countersError) {
      throw countersError;
    }
    productCounterId = customCounterId ?? counters?.[0]?.id ?? null;

    const { data, error } = await ownerClient.rpc("create_product_with_opening_stock", {
      product_payload: {
        id: productId,
        storeId: provisionedClient.storeId,
        branchId: mainBranchId,
        counterId: productCounterId,
        name: "Smoke Stock Item",
        sku: productSku,
        price: 1000,
        cost: 650,
        stock: 3,
        lowStockThreshold: 1,
        trackingModes: ["simple"],
        category: "Smoke",
        color: "#0f766e"
      }
    });

    if (error) {
      throw error;
    }
    if (data !== productId) {
      throw new Error("Product RPC did not return the created product id");
    }
  });

  await runStep("client owner can update a product without changing its audited stock", async () => {
    const { data, error } = await ownerClient.rpc("update_product_catalog", {
      product_payload: {
        id: productId,
        storeId: provisionedClient.storeId,
        counterId: productCounterId,
        name: "Smoke Stock Item Revised",
        sku: productSku,
        price: 1200,
        cost: 700,
        // The guarded RPC intentionally ignores stock changes; use a movement instead.
        stock: 999,
        lowStockThreshold: 2,
        trackingModes: ["simple"],
        category: "Revised Smoke",
        color: "#2563eb"
      }
    });

    if (error || data !== productId) {
      throw error ?? new Error("Product update RPC did not return the updated product id");
    }

    const { data: product, error: readError } = await ownerClient
      .from("products")
      .select("name, price, cost, stock, low_stock_threshold, tracking_modes, custom_fields")
      .eq("id", productId)
      .single();

    if (readError) {
      throw readError;
    }
    if (
      product.name !== "Smoke Stock Item Revised" ||
      Number(product.price) !== 1200 ||
      Number(product.cost) !== 700 ||
      Number(product.stock) !== 3 ||
      Number(product.low_stock_threshold) !== 2 ||
      product.tracking_modes?.length !== 1 ||
      product.tracking_modes?.[0] !== "simple" ||
      product.custom_fields?.category !== "Revised Smoke"
    ) {
      throw new Error("Product catalog update changed the wrong fields or modified stock");
    }
  });

  await runStep("shop owner can transfer stock while branch catalogs remain separate", async () => {
    const { data, error } = await ownerClient.rpc("transfer_branch_inventory", {
      target_store_id: provisionedClient.storeId,
      source_branch_id: mainBranchId,
      destination_branch_id: secondaryBranchId,
      target_product_id: productId,
      transfer_quantity: 1,
      transfer_reason: "Smoke branch transfer"
    });
    if (
      error ||
      data?.sourceBranchId !== mainBranchId ||
      data?.destinationBranchId !== secondaryBranchId ||
      Number(data?.sourceQuantityAfter) !== 2 ||
      Number(data?.destinationQuantityAfter) !== 1
    ) {
      throw error ?? new Error("Branch transfer did not preserve separate inventory balances");
    }

    const [mainCatalogResult, secondaryCatalogResult] = await Promise.all([
      ownerClient.rpc("get_owner_catalog", {
        target_store_id: provisionedClient.storeId,
        target_branch_id: mainBranchId
      }),
      ownerClient.rpc("get_owner_catalog", {
        target_store_id: provisionedClient.storeId,
        target_branch_id: secondaryBranchId
      })
    ]);
    if (mainCatalogResult.error || secondaryCatalogResult.error) {
      throw mainCatalogResult.error ?? secondaryCatalogResult.error;
    }

    const mainItem = (mainCatalogResult.data ?? []).find((item) => item.id === productId);
    const secondaryItem = (secondaryCatalogResult.data ?? []).find((item) => item.id === productId);
    if (
      Number(mainItem?.stock) !== 2 ||
      Number(secondaryItem?.stock) !== 1 ||
      Number(mainItem?.cost) !== 700 ||
      Number(secondaryItem?.cost) !== 700
    ) {
      throw new Error("Owner branch catalogs returned the wrong inventory or cost values");
    }
  });

  await runStep("shop owner can configure a server-trusted checkout tax rate", async () => {
    const { data, error } = await ownerClient.rpc("update_store_checkout_settings", {
      target_store_id: provisionedClient.storeId,
      tax_rate_value: 0.05
    });
    const settings = Array.isArray(data) ? data[0] : data;
    if (error || Number(settings?.tax_rate) !== 0.05) {
      throw error ?? new Error("Shop checkout tax rate was not saved");
    }
  });

  await runStep("client owner can create a separate manager PIN profile", async () => {
    const { data, error } = await ownerClient.rpc("save_cashier_profile", {
      target_store_id: provisionedClient.storeId,
      profile_id: null,
      profile_name: "Smoke Manager",
      profile_role: "manager",
      profile_pin: smokeManagerPin,
      profile_is_active: true,
      profile_branch_ids: [mainBranchId]
    });

    const profile = Array.isArray(data) ? data[0] : data;
    if (error || !profile?.id || profile.role !== "manager") {
      throw error ?? new Error("Manager profile was not created");
    }
  });

  await runStep("registered terminal exchanges its cashier PIN for a restricted session", async () => {
    const { data: deviceRows, error: deviceError } = await ownerClient.rpc("register_cashier_terminal_device", {
      target_store_id: provisionedClient.storeId,
      terminal_label: "Smoke terminal",
      target_branch_id: mainBranchId
    });
    if (deviceError) {
      throw deviceError;
    }

    const device = Array.isArray(deviceRows) ? deviceRows[0] : deviceRows;
    if (!device?.device_token || device.branch_id !== mainBranchId || !device.registered_terminal_label) {
      throw new Error("Terminal registration did not return a device secret");
    }
    terminalDeviceToken = device.device_token;

    const { data: sessionRows, error: sessionError } = await terminalClient.rpc("verify_cashier_pin", {
      target_store_id: provisionedClient.storeId,
      supplied_pin: smokeCashierPin,
      terminal_device_token: device.device_token
    });
    if (sessionError) {
      throw sessionError;
    }

    const session = Array.isArray(sessionRows) ? sessionRows[0] : sessionRows;
    terminalSessionToken = session?.session_token;
    if (!terminalSessionToken || !session?.expires_at || session.branch_id !== mainBranchId) {
      throw new Error("Cashier PIN did not create a restricted terminal session");
    }

    const { data: catalog, error: catalogError } = await terminalClient.rpc("get_terminal_catalog", {
      target_store_id: provisionedClient.storeId,
      terminal_token: terminalSessionToken
    });
    if (catalogError) {
      throw catalogError;
    }

    const item = (catalog ?? []).find((candidate) => candidate.id === productId);
    if (
      !item ||
      item.branch_id !== mainBranchId ||
      Number(item.price) !== 1200 ||
      Number(item.cost) !== 0 ||
      Object.keys(item.custom_fields ?? {}).some((key) => !["category", "color"].includes(key))
    ) {
      throw new Error("Cashier terminal catalog is missing the product or exposing its cost");
    }

    const { data: settingsRows, error: settingsError } = await terminalClient.rpc("get_store_checkout_settings", {
      target_store_id: provisionedClient.storeId,
      terminal_token: terminalSessionToken
    });
    const settings = Array.isArray(settingsRows) ? settingsRows[0] : settingsRows;
    if (settingsError || Number(settings?.tax_rate) !== 0.05) {
      throw settingsError ?? new Error("Cashier terminal did not receive the store checkout tax rate");
    }
  });

  await runStep("cashier terminal opens a named cash shift", async () => {
    const { data, error } = await terminalClient.rpc("open_cash_shift", {
      target_store_id: provisionedClient.storeId,
      terminal_token: terminalSessionToken,
      opening_float_value: 0,
      opening_note: "Smoke cashier opening"
    });
    const shift = Array.isArray(data) ? data[0] : data;
    if (error || !shift?.id || shift.branch_id !== mainBranchId || Number(shift.opening_float) !== 0) {
      throw error ?? new Error("Cashier cash shift did not open");
    }
    cashierShiftId = shift.id;
  });

  await runStep("sales require the exact cashier terminal, shift, and manager discount approval", async () => {
    const localId = randomUUID();
    const payload = {
      localId,
      storeId: provisionedClient.storeId,
      branchId: mainBranchId,
      storeName: provisionedClient.businessName,
      transactionNumber: `SMOKE-${Date.now()}`,
      cashierName: "Smoke Cashier",
      cashShiftId: cashierShiftId,
      createdAt: new Date().toISOString(),
      items: [
        {
          lineId: `${productId}:base`,
          productId,
          productName: "Tampered item name",
          sku: "TAMPERED-SKU",
          unitPrice: 1,
          unitCost: 1,
          quantity: 1
        }
      ],
      totals: {
        subtotal: 1200,
        discount: 0,
        tax: 60,
        total: 1260
      },
      payments: [
        {
          method: "cash",
          amount: 1260
        }
      ],
      syncStatus: "queued"
    };

    const { error: ownerSaleError } = await ownerClient.rpc("record_offline_transaction", {
      transaction_payload: { ...payload, localId: randomUUID(), transactionNumber: `OWNER-${Date.now()}` },
      terminal_token: null
    });
    if (!ownerSaleError?.message.includes("registered cashier terminal")) {
      throw new Error("A shop-owner session was able to bypass the registered terminal sale rule");
    }

    const forgedBranchLocalId = randomUUID();
    const { error: forgedBranchError } = await terminalClient.rpc("record_offline_transaction", {
      transaction_payload: {
        ...payload,
        localId: forgedBranchLocalId,
        branchId: secondaryBranchId,
        transactionNumber: `FORGED-BRANCH-${Date.now()}`
      },
      terminal_token: terminalSessionToken
    });
    if (!forgedBranchError?.message.includes("another branch")) {
      throw new Error("A cashier terminal was able to submit a sale for another branch");
    }

    const { data: forgedBranchRows, error: forgedBranchReadError } = await ownerClient
      .from("transactions")
      .select("id")
      .eq("store_id", provisionedClient.storeId)
      .eq("local_id", forgedBranchLocalId);
    if (forgedBranchReadError || forgedBranchRows?.length) {
      throw forgedBranchReadError ?? new Error("Rejected cross-branch receipt left a transaction behind");
    }

    const forgedTaxLocalId = randomUUID();
    const { error: forgedTaxError } = await terminalClient.rpc("record_offline_transaction", {
      transaction_payload: {
        ...payload,
        localId: forgedTaxLocalId,
        transactionNumber: `FORGED-TAX-${Date.now()}`,
        totals: { ...payload.totals, tax: 0, total: 1200 },
        payments: [{ method: "cash", amount: 1200 }]
      },
      terminal_token: terminalSessionToken
    });
    if (!forgedTaxError?.message.includes("checkout setting")) {
      throw new Error("Cashier was able to submit a sale with a forged tax total");
    }

    const { data: forgedTaxRows, error: forgedTaxReadError } = await ownerClient
      .from("transactions")
      .select("id")
      .eq("store_id", provisionedClient.storeId)
      .eq("local_id", forgedTaxLocalId);
    if (forgedTaxReadError || forgedTaxRows?.length) {
      throw forgedTaxReadError ?? new Error("Rejected forged-tax receipt left a transaction behind");
    }

    const { error: cashierDiscountError } = await terminalClient.rpc("record_offline_transaction", {
      transaction_payload: {
        ...payload,
        localId: randomUUID(),
        transactionNumber: `DISCOUNT-${Date.now()}`,
        totals: { ...payload.totals, discount: 100, tax: 55, total: 1155 },
        payments: [{ method: "cash", amount: 1155 }]
      },
      terminal_token: terminalSessionToken
    });
    if (!cashierDiscountError?.message.includes("Only a manager")) {
      throw new Error("An ordinary cashier was able to apply a discount");
    }

    const { data, error } = await terminalClient.rpc("record_offline_transaction", {
      transaction_payload: payload,
      terminal_token: terminalSessionToken
    });

    if (error) {
      throw error;
    }
    if (!data) {
      throw new Error("record_offline_transaction did not return a transaction id");
    }
    saleTransactionId = data;
    saleReceiptNumber = payload.transactionNumber;

    const { data: retryData, error: retryError } = await terminalClient.rpc("record_offline_transaction", {
      transaction_payload: payload,
      terminal_token: terminalSessionToken
    });
    if (retryError || retryData !== data) {
      throw retryError ?? new Error("Transaction retry was not idempotent");
    }

    const { data: transaction, error: readError } = await ownerClient
      .from("transactions")
      .select("id, branch_id, total, tax, cash_shift_id, member_id")
      .eq("id", data)
      .single();

    if (readError) {
      throw readError;
    }
    if (
      Number(transaction.total) !== 1260 ||
      Number(transaction.tax) !== 60 ||
      transaction.branch_id !== mainBranchId ||
      transaction.cash_shift_id !== cashierShiftId ||
      !transaction.member_id
    ) {
      throw new Error("Synced transaction total is incorrect");
    }

    const { data: transactionItem, error: itemReadError } = await ownerClient
      .from("transaction_items")
      .select("product_id, product_name, sku, unit_price, unit_cost, line_total, line_cost, gross_profit")
      .eq("transaction_id", data)
      .single();

    if (itemReadError) {
      throw itemReadError;
    }
    if (
      transactionItem.product_id !== productId ||
      transactionItem.product_name !== "Smoke Stock Item Revised" ||
      transactionItem.sku !== productSku ||
      Number(transactionItem.unit_price) !== 1200 ||
      Number(transactionItem.unit_cost) !== 700 ||
      Number(transactionItem.line_total) !== 1200 ||
      Number(transactionItem.line_cost) !== 700 ||
      Number(transactionItem.gross_profit) !== 500
    ) {
      throw new Error("Server did not preserve trusted product values or allocate the sale discount");
    }

    const { data: productAfterSale, error: productReadError } = await ownerClient
      .from("products")
      .select("stock")
      .eq("id", productId)
      .single();

    if (productReadError) {
      throw productReadError;
    }
    if (Number(productAfterSale.stock) !== 2) {
      throw new Error("Product stock was not deducted exactly once after synced sale");
    }

    const { data: movement, error: movementReadError } = await ownerClient
      .from("inventory_movements")
      .select("branch_id, movement_type, quantity_change, quantity_after")
      .eq("product_id", productId)
      .order("created_at", { ascending: false })
      .limit(1)
      .single();

    if (movementReadError) {
      throw movementReadError;
    }
    if (
      movement.branch_id !== mainBranchId ||
      movement.movement_type !== "sale" ||
      Number(movement.quantity_change) !== -1 ||
      Number(movement.quantity_after) !== 1
    ) {
      throw new Error("Sale inventory movement was not recorded correctly");
    }

    const [mainCatalogResult, secondaryCatalogResult] = await Promise.all([
      ownerClient.rpc("get_owner_catalog", {
        target_store_id: provisionedClient.storeId,
        target_branch_id: mainBranchId
      }),
      ownerClient.rpc("get_owner_catalog", {
        target_store_id: provisionedClient.storeId,
        target_branch_id: secondaryBranchId
      })
    ]);
    const mainItem = (mainCatalogResult.data ?? []).find((item) => item.id === productId);
    const secondaryItem = (secondaryCatalogResult.data ?? []).find((item) => item.id === productId);
    if (
      mainCatalogResult.error ||
      secondaryCatalogResult.error ||
      Number(mainItem?.stock) !== 1 ||
      Number(secondaryItem?.stock) !== 1
    ) {
      throw mainCatalogResult.error ?? secondaryCatalogResult.error ?? new Error("Sale crossed a branch inventory boundary");
    }
  });

  await runStep("cashier can close a reconciled cash shift", async () => {
    const { data, error } = await terminalClient.rpc("close_cash_shift", {
      target_store_id: provisionedClient.storeId,
      target_shift_id: cashierShiftId,
      terminal_token: terminalSessionToken,
      counted_cash_value: 1260,
      close_note: "Smoke cashier close"
    });
    const shift = Array.isArray(data) ? data[0] : data;
    if (error || Number(shift?.expected_cash) !== 1260 || Number(shift?.variance) !== 0) {
      throw error ?? new Error("Cashier shift did not reconcile to zero variance");
    }
  });

  await runStep("manager can return a receipt, restock it, and reconcile the refund", async () => {
    const { data: managerSessionRows, error: managerSessionError } = await terminalClient.rpc("verify_cashier_pin", {
      target_store_id: provisionedClient.storeId,
      supplied_pin: smokeManagerPin,
      terminal_device_token: terminalDeviceToken
    });
    if (managerSessionError) {
      throw managerSessionError;
    }
    const managerSession = Array.isArray(managerSessionRows) ? managerSessionRows[0] : managerSessionRows;
    if (
      !managerSession?.session_token ||
      managerSession.cashier_role !== "manager" ||
      managerSession.branch_id !== mainBranchId
    ) {
      throw new Error("Manager PIN did not create a manager terminal session");
    }

    const { data: managerShiftRows, error: managerShiftError } = await terminalClient.rpc("open_cash_shift", {
      target_store_id: provisionedClient.storeId,
      terminal_token: managerSession.session_token,
      opening_float_value: 1260,
      opening_note: "Smoke manager refund float"
    });
    const managerShift = Array.isArray(managerShiftRows) ? managerShiftRows[0] : managerShiftRows;
    if (managerShiftError || !managerShift?.id || managerShift.branch_id !== mainBranchId) {
      throw managerShiftError ?? new Error("Manager cash shift did not open");
    }

    const { data: returnableData, error: returnableError } = await terminalClient.rpc("get_returnable_transaction", {
      target_store_id: provisionedClient.storeId,
      receipt_number: saleReceiptNumber,
      terminal_token: managerSession.session_token
    });
    const returnable = Array.isArray(returnableData) ? returnableData[0] : returnableData;
    const returnableLine = returnable?.items?.[0];
    if (
      returnableError ||
      returnable?.id !== saleTransactionId ||
      Number(returnable?.tax) !== 60 ||
      Number(returnable?.merchandiseTotal) !== 1200 ||
      Number(returnableLine?.availableQuantity) !== 1
    ) {
      throw returnableError ?? new Error("Completed sale was not available for manager return");
    }

    const { data: returnData, error: returnError } = await terminalClient.rpc("process_pos_return", {
      target_store_id: provisionedClient.storeId,
      original_transaction_id: saleTransactionId,
      return_lines: [{ originalTransactionItemId: returnableLine.id, quantity: 1, restock: true }],
      refund_method: "cash",
      return_reason: "Smoke test return",
      terminal_token: managerSession.session_token
    });
    const processedReturn = Array.isArray(returnData) ? returnData[0] : returnData;
    if (
      returnError ||
      !processedReturn?.id ||
      Number(processedReturn.refundAmount) !== 1260 ||
      Number(processedReturn.merchandiseRefund) !== 1200 ||
      Number(processedReturn.refundTax) !== 60 ||
      "restockedCost" in processedReturn
    ) {
      throw returnError ?? new Error("Manager return did not create a refund transaction");
    }

    const { data: productAfterReturn, error: productAfterReturnError } = await ownerClient
      .from("products")
      .select("stock")
      .eq("id", productId)
      .single();
    if (productAfterReturnError || Number(productAfterReturn?.stock) !== 3) {
      throw productAfterReturnError ?? new Error("Returned stock was not restored exactly once");
    }

    const [mainCatalogResult, secondaryCatalogResult] = await Promise.all([
      ownerClient.rpc("get_owner_catalog", {
        target_store_id: provisionedClient.storeId,
        target_branch_id: mainBranchId
      }),
      ownerClient.rpc("get_owner_catalog", {
        target_store_id: provisionedClient.storeId,
        target_branch_id: secondaryBranchId
      })
    ]);
    const mainItem = (mainCatalogResult.data ?? []).find((item) => item.id === productId);
    const secondaryItem = (secondaryCatalogResult.data ?? []).find((item) => item.id === productId);
    if (
      mainCatalogResult.error ||
      secondaryCatalogResult.error ||
      Number(mainItem?.stock) !== 2 ||
      Number(secondaryItem?.stock) !== 1
    ) {
      throw mainCatalogResult.error ?? secondaryCatalogResult.error ?? new Error("Returned stock crossed a branch inventory boundary");
    }

    const { data: closedManagerShiftRows, error: closedManagerShiftError } = await terminalClient.rpc("close_cash_shift", {
      target_store_id: provisionedClient.storeId,
      target_shift_id: managerShift.id,
      terminal_token: managerSession.session_token,
      counted_cash_value: 0,
      close_note: "Smoke manager close"
    });
    const closedManagerShift = Array.isArray(closedManagerShiftRows)
      ? closedManagerShiftRows[0]
      : closedManagerShiftRows;
    if (
      closedManagerShiftError ||
      Number(closedManagerShift?.expected_cash) !== 0 ||
      Number(closedManagerShift?.variance) !== 0
    ) {
      throw closedManagerShiftError ?? new Error("Manager refund shift did not reconcile to zero variance");
    }
  });

  await runStep("shop owner can clear the smoke checkout tax rate", async () => {
    const { data, error } = await ownerClient.rpc("update_store_checkout_settings", {
      target_store_id: provisionedClient.storeId,
      tax_rate_value: 0
    });
    const settings = Array.isArray(data) ? data[0] : data;
    if (error || Number(settings?.tax_rate) !== 0) {
      throw error ?? new Error("Smoke checkout tax rate was not reset");
    }
  });

  console.log(`Smoke client created: ${ownerEmail}`);
  console.log("Delete the smoke client/Auth user later if you do not want test data in production.");
}

main().catch((error) => {
  console.error("\nSmoke test failed:");
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
