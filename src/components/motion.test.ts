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
describe("Batch 2 POS pro motion", () => {
  it("provides detents, FLIP, skeleton, sync bar, shared element", () => {
    for (const n of ["useSheetDetent","SheetHandle","useFlipList","SkeletonGrid","SyncBar","withSharedElement"]) expect(motion).toContain(n);
    for (const n of [".sheet-detent-0",".squish-group",".island-pill",".pin-shake",".skeleton-tile",".sync-bar-fill"]) expect(css).toContain(n);
  });
});
