import { describe, expect, it } from "vitest";
import {
  buildReturnLinesPayload,
  resolveReturnAttempt,
  returnAttemptFingerprint,
  type ReturnLineInput
} from "./returnService";

const lines: ReturnLineInput[] = [
  { originalTransactionItemId: "item-b", quantity: 1, restock: true },
  { originalTransactionItemId: "item-a", quantity: 2, restock: false }
];

describe("return idempotency attempt key", () => {
  it("reuses the same UUID when an unchanged return is retried", () => {
    let minted = 0;
    const generate = () => `uuid-${++minted}`;
    const fingerprint = returnAttemptFingerprint("sale-1", lines, "cash", "damaged");
    const first = resolveReturnAttempt(null, fingerprint, generate);
    const retry = resolveReturnAttempt(first, fingerprint, generate);
    expect(retry.clientReturnId).toBe(first.clientReturnId);
    expect(minted).toBe(1);
  });

  it("mints a new UUID for a new or edited return", () => {
    let minted = 0;
    const generate = () => `uuid-${++minted}`;
    const first = resolveReturnAttempt(
      null,
      returnAttemptFingerprint("sale-1", lines, "cash", "damaged"),
      generate
    );
    const editedQty = resolveReturnAttempt(
      first,
      returnAttemptFingerprint(
        "sale-1",
        [{ ...lines[0], quantity: 2 }, lines[1]],
        "cash",
        "damaged"
      ),
      generate
    );
    const otherReceipt = resolveReturnAttempt(
      first,
      returnAttemptFingerprint("sale-2", lines, "cash", "damaged"),
      generate
    );
    const afterSuccess = resolveReturnAttempt(
      null,
      returnAttemptFingerprint("sale-1", lines, "cash", "damaged"),
      generate
    );
    expect(editedQty.clientReturnId).not.toBe(first.clientReturnId);
    expect(otherReceipt.clientReturnId).not.toBe(first.clientReturnId);
    expect(afterSuccess.clientReturnId).not.toBe(first.clientReturnId);
  });

  it("fingerprint is stable across line order and reason whitespace", () => {
    expect(returnAttemptFingerprint("sale-1", lines, "cash", " damaged ")).toBe(
      returnAttemptFingerprint("sale-1", [...lines].reverse(), "cash", "damaged")
    );
  });

  it("embeds the key on every return line, and omits it for legacy calls", () => {
    expect(buildReturnLinesPayload(lines, "uuid-1")).toEqual([
      { ...lines[0], clientReturnId: "uuid-1" },
      { ...lines[1], clientReturnId: "uuid-1" }
    ]);
    expect(buildReturnLinesPayload(lines)).toEqual(lines);
    expect(buildReturnLinesPayload(lines)[0]).not.toHaveProperty("clientReturnId");
  });
});
