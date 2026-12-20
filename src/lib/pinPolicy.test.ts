import { describe, expect, it } from "vitest";
import { isWeakPin, pinPolicyErrorKey } from "./pinPolicy";

describe("isWeakPin", () => {
  it("blocks repeated digits", () => {
    for (const pin of ["0000", "1111", "7777", "111111"]) expect(isWeakPin(pin)).toBe(true);
  });
  it("blocks sequential runs both ways", () => {
    for (const pin of ["1234", "4321", "0123", "9876", "123456", "654321"]) {
      expect(isWeakPin(pin)).toBe(true);
    }
  });
  it("blocks alternating and repeated-block PINs", () => {
    for (const pin of ["1212", "2121", "1010", "123123", "456456"]) {
      expect(isWeakPin(pin)).toBe(true);
    }
  });
  it("blocks common keypad/year PINs", () => {
    for (const pin of ["2580", "2026", "112233"]) expect(isWeakPin(pin)).toBe(true);
  });
  it("allows ordinary PINs", () => {
    for (const pin of ["1357", "2468", "90210", "481516", "7391"]) {
      expect(isWeakPin(pin)).toBe(false);
    }
  });
  it("does not pattern-block alphanumeric staff PINs", () => {
    expect(isWeakPin("a1b2")).toBe(false);
    expect(pinPolicyErrorKey("shop9")).toBeNull();
  });
});

describe("pinPolicyErrorKey", () => {
  it("requires at least four characters", () => {
    expect(pinPolicyErrorKey("123")).toBe("pin.tooShort");
    expect(pinPolicyErrorKey("")).toBe("pin.tooShort");
  });
  it("flags weak PINs and accepts strong ones", () => {
    expect(pinPolicyErrorKey("1234")).toBe("pin.weak");
    expect(pinPolicyErrorKey("7391")).toBeNull();
  });
});
