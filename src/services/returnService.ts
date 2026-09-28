import { isSupabaseUuid } from "./catalogService";
import { isSupabaseConfigured, supabase } from "./supabase";
import type { PaymentMethod } from "../types/pos";

export interface ReturnableSaleLine {
  id: string;
  productName: string;
  sku: string;
  quantity: number;
  availableQuantity: number;
  unitPrice: number;
  productId?: string;
  canRestock: boolean;
}

export interface ReturnableSale {
  id: string;
  transactionNumber: string;
  createdAt: string;
  cashierName: string;
  total: number;
  tax: number;
  merchandiseTotal: number;
  returnedMerchandiseTotal: number;
  returnedTaxTotal: number;
  paymentMethod: PaymentMethod;
  items: ReturnableSaleLine[];
}

export interface ReturnLineInput {
  originalTransactionItemId: string;
  quantity: number;
  restock: boolean;
}

interface ReturnableSaleItemRpc {
  id?: string;
  productName?: string;
  sku?: string;
  quantity?: number | string;
  availableQuantity?: number | string;
  unitPrice?: number | string;
  productId?: string | null;
  canRestock?: boolean;
}

interface ReturnableSaleRpc {
  id?: string;
  transactionNumber?: string;
  createdAt?: string;
  cashierName?: string;
  total?: number | string;
  tax?: number | string;
  merchandiseTotal?: number | string;
  returnedMerchandiseTotal?: number | string;
  returnedTaxTotal?: number | string;
  paymentMethod?: PaymentMethod;
  items?: ReturnableSaleItemRpc[];
}

function unsupported(storeId: string, terminalToken: string) {
  return !isSupabaseConfigured || !supabase || !isSupabaseUuid(storeId) || !terminalToken;
}

function mapReturnableSale(value: ReturnableSaleRpc): ReturnableSale | undefined {
  if (!value.id || !value.transactionNumber || !value.createdAt) {
    return undefined;
  }

  return {
    id: value.id,
    transactionNumber: value.transactionNumber,
    createdAt: value.createdAt,
    cashierName: value.cashierName || "Cashier",
    total: Number(value.total ?? 0),
    tax: Number(value.tax ?? 0),
    merchandiseTotal: Number(value.merchandiseTotal ?? 0),
    returnedMerchandiseTotal: Number(value.returnedMerchandiseTotal ?? 0),
    returnedTaxTotal: Number(value.returnedTaxTotal ?? 0),
    paymentMethod: value.paymentMethod ?? "cash",
    items: (value.items ?? [])
      .filter((item): item is Required<Pick<ReturnableSaleItemRpc, "id" | "productName">> & ReturnableSaleItemRpc => Boolean(item.id && item.productName))
      .map((item) => ({
        id: item.id!,
        productName: item.productName!,
        sku: item.sku ?? "",
        quantity: Number(item.quantity ?? 0),
        availableQuantity: Math.max(0, Number(item.availableQuantity ?? 0)),
        unitPrice: Number(item.unitPrice ?? 0),
        productId: item.productId ?? undefined,
        canRestock: Boolean(item.canRestock)
      }))
  };
}

export async function findReturnableSale(storeId: string, receiptNumber: string, terminalToken: string) {
  if (unsupported(storeId, terminalToken)) {
    return { skippedReason: "Returns are available after this manager terminal is connected to Supabase." };
  }

  const { data, error } = await supabase!.rpc("get_returnable_transaction", {
    target_store_id: storeId,
    receipt_number: receiptNumber.trim(),
    terminal_token: terminalToken
  });

  if (error) {
    return { error: error.message };
  }

  const sale = mapReturnableSale((data ?? {}) as ReturnableSaleRpc);
  return sale ? { sale } : { error: "The receipt could not be read." };
}

export async function processPosReturn(
  storeId: string,
  originalTransactionId: string,
  lines: ReturnLineInput[],
  refundMethod: Exclude<PaymentMethod, "split">,
  reason: string,
  terminalToken: string
) {
  if (unsupported(storeId, terminalToken) || !isSupabaseUuid(originalTransactionId)) {
    return { skippedReason: "Returns are available after this manager terminal is connected to Supabase." };
  }

  const { data, error } = await supabase!.rpc("process_pos_return", {
    target_store_id: storeId,
    original_transaction_id: originalTransactionId,
    return_lines: lines,
    refund_method: refundMethod,
    return_reason: reason.trim(),
    terminal_token: terminalToken
  });

  if (error) {
    return { error: error.message };
  }

  const result = (data ?? {}) as {
    transactionNumber?: string;
    refundAmount?: number | string;
    merchandiseRefund?: number | string;
    refundTax?: number | string;
  };
  return {
    transactionNumber: result.transactionNumber,
    refundAmount: Number(result.refundAmount ?? 0),
    // These values were added after the original return RPC. Keep them absent
    // for an older deployment so the UI can use its estimate instead of
    // mistaking an unavailable server value for a real zero.
    merchandiseRefund:
      result.merchandiseRefund === undefined ? undefined : Number(result.merchandiseRefund),
    refundTax: result.refundTax === undefined ? undefined : Number(result.refundTax)
  };
}
