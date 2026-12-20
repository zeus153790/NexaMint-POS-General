import { describe, expect, it } from "vitest";
import { isValidExpiryDate, planOpeningStock } from "./openingExpiry";

const base = { id: "11111111-1111-4111-8111-111111111111", stock: 24, cost: 1500 };

describe("opening stock expiry plan", () => {
  it("creates with zero stock and receives a dated lot when expiry is set", () => {
    const plan = planOpeningStock({ ...base, openingExpiryDate: "2027-06-30" });
    expect(plan.createStock).toBe(0);
    expect(plan.receiveLine).toEqual({
      movementId: base.id,
      productId: base.id,
      quantity: 24,
      unitCost: 1500,
      expiryDate: "2027-06-30"
    });
  });

  it("is retry-stable: the same product always plans the same movement id", () => {
    const first = planOpeningStock({ ...base, openingExpiryDate: "2027-06-30" });
    const retry = planOpeningStock({ ...base, openingExpiryDate: "2027-06-30" });
    expect(retry.receiveLine?.movementId).toBe(first.receiveLine?.movementId);
  });

  it("keeps plain opening stock when no expiry date is entered", () => {
    expect(planOpeningStock(base)).toEqual({ createStock: 24 });
    expect(planOpeningStock({ ...base, openingExpiryDate: "" })).toEqual({ createStock: 24 });
  });

  it("does not plan a lot for zero stock or a malformed date", () => {
    expect(planOpeningStock({ ...base, stock: 0, openingExpiryDate: "2027-06-30" }))
      .toEqual({ createStock: 0 });
    expect(planOpeningStock({ ...base, openingExpiryDate: "30/06/2027" }))
      .toEqual({ createStock: 24 });
  });

  it("validates real calendar dates only", () => {
    expect(isValidExpiryDate("2027-02-28")).toBe(true);
    expect(isValidExpiryDate("2027-02-30")).toBe(false);
    expect(isValidExpiryDate("2027-13-01")).toBe(false);
    expect(isValidExpiryDate(undefined)).toBe(false);
  });
});
