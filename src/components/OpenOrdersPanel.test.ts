import { describe, expect, it } from "vitest";

const sources = import.meta.glob<string>("./OpenOrdersPanel.tsx", {
  query: "?raw",
  import: "default",
  eager: true
});
const panel = sources["./OpenOrdersPanel.tsx"];

describe("OpenOrdersPanel loading state", () => {
  it("clears loading after silent refreshes (initial load is silent)", () => {
    // Regression: the initial load runs via useLiveRefresh as refresh(true).
    // Gating setLoading(false) on !silent left the panel stuck on
    // "Loading orders..." forever with fetched orders hidden behind it,
    // and the Refresh button disabled by the same flag.
    expect(panel).toContain("useLiveRefresh");
    expect(panel).not.toContain("if (!silent) setLoading(false)");
    expect(panel).toMatch(/finally \{[\s\S]*?setLoading\(false\);[\s\S]*?\}/);
  });

  it("does not blank an already-loaded list on refresh", () => {
    expect(panel).toContain("if (!silent && orders.length === 0) setLoading(true)");
  });
});
