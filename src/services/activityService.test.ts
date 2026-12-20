import { describe, expect, it } from "vitest";
import { isMissingRpcError } from "./activityService";

describe("isMissingRpcError (pre-migration feature detection)", () => {
  it("detects PostgREST missing-function errors", () => {
    expect(isMissingRpcError({ code: "PGRST202", message: "Could not find the function" })).toBe(true);
    expect(
      isMissingRpcError({
        message: "Could not find the function public.list_pos_audit_log in the schema cache"
      })
    ).toBe(true);
    expect(isMissingRpcError({ code: "42883", message: "function does not exist" })).toBe(true);
  });

  it("does not swallow real errors", () => {
    expect(isMissingRpcError({ code: "P0001", message: "Activity access denied" })).toBe(false);
    expect(isMissingRpcError(null)).toBe(false);
    expect(isMissingRpcError(undefined)).toBe(false);
    expect(isMissingRpcError({})).toBe(false);
  });
});
