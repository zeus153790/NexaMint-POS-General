import { describe, expect, it } from "vitest";

/**
 * Regression guard for the 2026-12-19 white-screen bug: the Finances and
 * Business Tools panels selected `state.branches.filter(...)` directly in
 * a Zustand selector. That returns a NEW array on every snapshot check,
 * so React re-rendered forever ("Maximum update depth exceeded") and the
 * whole POS went white with no error boundary to catch it.
 *
 * Rule: selectors must return stable references (raw state slices or
 * primitives). Derive filtered/mapped arrays with useMemo instead.
 */
const componentSources = import.meta.glob<string>("./*.tsx", {
  query: "?raw",
  import: "default",
  eager: true
});
const appSource = import.meta.glob<string>("../App.tsx", {
  query: "?raw",
  import: "default",
  eager: true
});

describe("Zustand selector stability", () => {
  it("no component filters/maps inside a usePOSStore selector", () => {
    const offenders: string[] = [];
    for (const [file, source] of Object.entries({ ...componentSources, ...appSource })) {
      // Match single-line selectors: usePOSStore((state) => state.x.filter(...)
      for (const match of source.matchAll(/usePOSStore\(\(state\)\s*=>\s*state\.[\w.]+\.(filter|map|slice|sort)\(/g)) {
        offenders.push(`${file}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("filtering a stable array in useMemo keeps identity between renders", () => {
    const branches = [
      { id: "a", isActive: true },
      { id: "b", isActive: false }
    ];
    // The old selector pattern: new identity every call -> render loop.
    const oldSelector = () => branches.filter((branch) => branch.isActive);
    expect(oldSelector()).not.toBe(oldSelector());
    // The fixed pattern derives once per input identity (useMemo).
    let cached: typeof branches | undefined;
    let cachedFor: typeof branches | undefined;
    const memoized = () => {
      if (cachedFor !== branches) {
        cachedFor = branches;
        cached = branches.filter((branch) => branch.isActive);
      }
      return cached;
    };
    expect(memoized()).toBe(memoized());
  });
});
