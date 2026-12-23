import { isSupabaseConfigured, supabase } from "./supabase";
import type { DiscountApproval } from "../stores/posStore";

export interface DiscountApprovalResult {
  approval?: DiscountApproval;
  /** "unavailable" = RPC/migration not applied yet; "rejected" = PIN not accepted. */
  errorKind?: "unavailable" | "rejected";
  error?: string;
}

/**
 * Ask the server to approve a discount for the signed-in cashier terminal
 * with a manager's PIN, without switching sessions. The returned token is
 * single-use, bound to this terminal/cashier/amount, and consumed by the
 * sale RPC on sync (see migration 20261220160000). Pre-migration the RPC
 * is absent and this reports "unavailable" so the UI can say a manager
 * must sign in instead — the discount is never silently allowed.
 */
export async function approveTerminalDiscount(
  storeId: string,
  terminalToken: string,
  managerPin: string,
  discountAmount: number
): Promise<DiscountApprovalResult> {
  if (!isSupabaseConfigured || !supabase) {
    return { errorKind: "unavailable" };
  }
  const { data, error } = await supabase.rpc("approve_terminal_discount", {
    target_store_id: storeId,
    terminal_token: terminalToken,
    manager_pin: managerPin,
    discount_amount: discountAmount
  });
  if (error) {
    const message = error.message ?? "";
    if (
      message.includes("approve_terminal_discount") ||
      message.toLowerCase().includes("could not find the function") ||
      message.toLowerCase().includes("schema cache")
    ) {
      return { errorKind: "unavailable", error: message };
    }
    return { errorKind: "rejected", error: message };
  }
  const row = (Array.isArray(data) ? data[0] : data) as
    | {
        approval_token?: string;
        manager_name?: string;
        max_discount?: number | string;
        expires_at?: string;
      }
    | null
    | undefined;
  if (!row?.approval_token || !row.expires_at) {
    return { errorKind: "rejected" };
  }
  return {
    approval: {
      token: row.approval_token,
      managerName: row.manager_name ?? "Manager",
      maxDiscount: Number(row.max_discount ?? discountAmount),
      expiresAt: row.expires_at
    }
  };
}

/** True when an approval covers this discount right now. */
export function discountApprovalCovers(
  approval: DiscountApproval | null,
  discount: number,
  now = Date.now()
): boolean {
  return Boolean(
    approval &&
      discount > 0 &&
      discount <= approval.maxDiscount &&
      new Date(approval.expiresAt).getTime() > now
  );
}

/**
 * Manager-PIN approval for a plain cashier's manual items (Batch C).
 * Same single-use token pattern as discounts; the sale RPC consumes it
 * and rejects unapproved manual lines. Pre-migration the RPC is absent
 * and this reports "unavailable" so the UI blocks the manual item —
 * never silently allowed.
 */
export async function approveTerminalManualItem(
  storeId: string,
  terminalToken: string,
  managerPin: string,
  manualAmount: number
): Promise<DiscountApprovalResult> {
  if (!isSupabaseConfigured || !supabase) {
    return { errorKind: "unavailable" };
  }
  const { data, error } = await supabase.rpc("approve_terminal_manual_item", {
    target_store_id: storeId,
    terminal_token: terminalToken,
    manager_pin: managerPin,
    manual_amount: manualAmount
  });
  if (error) {
    const message = error.message ?? "";
    if (
      message.includes("approve_terminal_manual_item") ||
      message.toLowerCase().includes("could not find the function") ||
      message.toLowerCase().includes("schema cache")
    ) {
      return { errorKind: "unavailable", error: message };
    }
    return { errorKind: "rejected", error: message };
  }
  const row = (Array.isArray(data) ? data[0] : data) as
    | {
        approval_token?: string;
        manager_name?: string;
        max_amount?: number | string;
        expires_at?: string;
      }
    | null
    | undefined;
  if (!row?.approval_token || !row.expires_at) {
    return { errorKind: "rejected" };
  }
  return {
    approval: {
      token: row.approval_token,
      managerName: row.manager_name ?? "Manager",
      maxDiscount: Number(row.max_amount ?? manualAmount),
      expiresAt: row.expires_at
    }
  };
}

/** Manual-item approval coverage (amount = cart manual total). */
export const manualApprovalCovers = discountApprovalCovers;
