import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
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
  const ownerPassword = env.SUPABASE_SMOKE_CLIENT_PASSWORD || `Smoke-${randomUUID().slice(0, 8)}-Pos`;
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
        modules: ["manual_sales", "camera_scan", "hardware_scan", "counters", "browser_print"],
        monthlyPrice: 0,
        setupFee: 0,
        trialDays: 7,
        cashierPin: "2468",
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

  await runStep("provisioned client owner can sign in and read their client", async () => {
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

    const { data, error } = await ownerClient
      .from("platform_clients")
      .select("id, store_id, cashier_pin, modules")
      .eq("auth_user_id", user.id)
      .single();

    if (error) {
      throw error;
    }
    if (data.store_id !== provisionedClient.storeId || data.cashier_pin !== "2468") {
      throw new Error("Provisioned client data does not match expected store/PIN");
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

  await runStep("client owner can sync an offline sale", async () => {
    const localId = randomUUID();
    const productId = randomUUID();
    const productSku = `SMOKE-${Date.now()}`;
    const { error: productError } = await ownerClient.from("products").insert({
      id: productId,
      store_id: provisionedClient.storeId,
      name: "Smoke Stock Item",
      sku: productSku,
      price: 1000,
      cost: 650,
      stock: 3,
      low_stock_threshold: 1,
      tracking_modes: ["simple"],
      custom_fields: {
        category: "Smoke",
        color: "#0f766e"
      }
    });

    if (productError) {
      throw productError;
    }

    const { data, error } = await ownerClient.rpc("record_offline_transaction", {
      transaction_payload: {
        localId,
        storeId: provisionedClient.storeId,
        storeName: provisionedClient.businessName,
        transactionNumber: `SMOKE-${Date.now()}`,
        cashierName: "Smoke Cashier",
        createdAt: new Date().toISOString(),
        items: [
          {
            lineId: `${productId}:base`,
            productId,
            productName: "Smoke Stock Item",
            sku: productSku,
            unitPrice: 1000,
            unitCost: 650,
            quantity: 1
          }
        ],
        totals: {
          subtotal: 1000,
          discount: 0,
          tax: 0,
          total: 1000
        },
        payments: [
          {
            method: "cash",
            amount: 1000
          }
        ],
        syncStatus: "queued"
      }
    });

    if (error) {
      throw error;
    }
    if (!data) {
      throw new Error("record_offline_transaction did not return a transaction id");
    }

    const { data: transaction, error: readError } = await ownerClient
      .from("transactions")
      .select("id, total")
      .eq("id", data)
      .single();

    if (readError) {
      throw readError;
    }
    if (Number(transaction.total) !== 1000) {
      throw new Error("Synced transaction total is incorrect");
    }

    const { data: transactionItem, error: itemReadError } = await ownerClient
      .from("transaction_items")
      .select("product_id, unit_cost, line_cost, gross_profit")
      .eq("transaction_id", data)
      .single();

    if (itemReadError) {
      throw itemReadError;
    }
    if (
      transactionItem.product_id !== productId ||
      Number(transactionItem.unit_cost) !== 650 ||
      Number(transactionItem.line_cost) !== 650 ||
      Number(transactionItem.gross_profit) !== 350
    ) {
      throw new Error("Synced transaction item profit fields are incorrect");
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
      throw new Error("Product stock was not deducted after synced sale");
    }

    const { data: movement, error: movementReadError } = await ownerClient
      .from("inventory_movements")
      .select("movement_type, quantity_change, quantity_after")
      .eq("product_id", productId)
      .order("created_at", { ascending: false })
      .limit(1)
      .single();

    if (movementReadError) {
      throw movementReadError;
    }
    if (
      movement.movement_type !== "sale" ||
      Number(movement.quantity_change) !== -1 ||
      Number(movement.quantity_after) !== 2
    ) {
      throw new Error("Sale inventory movement was not recorded correctly");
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
