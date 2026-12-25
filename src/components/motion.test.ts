// @ts-ignore -- node:fs types are not installed
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
const motion = readFileSync(new URL("./motion.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../styles/global.css", import.meta.url), "utf8");
describe("Batch 1 POS core motion", () => {
  it("provides rolling digits, success check, hold, progress, stacked toasts", () => {
    for (const n of ["RollingMoney","SuccessCheck","HoldConfirmButton","ProgressButton","ToastStack"]) expect(motion).toContain(n);
  });
  it("reduced-motion safe", () => {
    expect(css).toContain("prefers-reduced-motion");
    expect(css).toContain(".rolling-digit-col");
  });
});
