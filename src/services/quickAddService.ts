import { isSupabaseConfigured, supabase } from "./supabase";

export interface QuickAddResult {
  productId?: string;
  /** "unavailable" = Batch C migration not applied yet. */
  errorKind?: "unavailable" | "rejected";
  error?: string;
}

/**
 * Unknown-barcode quick-add from a cashier/manager terminal (Batch C).
 * Manager terminals create directly; plain cashiers need a manager PIN
 * (verified server-side with the shared lockout counters). Owners use
 * the normal catalog create path instead.
 */
export async function createTerminalQuickProduct(input: {
  storeId: string;
  terminalToken: string;
  managerPin: string;
  productId: string;
  name: string;
  barcode: string;
  price: number;
  stock: number;
}): Promise<QuickAddResult> {
  if (!isSupabaseConfigured || !supabase) {
    return { errorKind: "unavailable" };
  }
  const { data, error } = await supabase.rpc("create_terminal_quick_product", {
    target_store_id: input.storeId,
    terminal_token: input.terminalToken,
    manager_pin: input.managerPin,
    product_payload: {
      id: input.productId,
      name: input.name,
      barcode: input.barcode,
      price: input.price,
      stock: input.stock
    }
  });
  if (error) {
    const message = error.message ?? "";
    if (
      message.includes("create_terminal_quick_product") ||
      message.toLowerCase().includes("could not find the function") ||
      message.toLowerCase().includes("schema cache")
    ) {
      return { errorKind: "unavailable", error: message };
    }
    return { errorKind: "rejected", error: message };
  }
  return { productId: typeof data === "string" ? data : input.productId };
}
