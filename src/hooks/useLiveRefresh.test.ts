import { describe, expect, it, vi } from "vitest";
import { createLiveRefresher } from "./useLiveRefresh";

describe("createLiveRefresher (cross-device polling gate)", () => {
  it("dedupes overlapping triggers while a refresh is in flight", async () => {
    let release!: () => void;
    const refresh = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const refresher = createLiveRefresher(refresh);
    const first = refresher.trigger(true);
    const second = refresher.trigger(true);
    const third = refresher.trigger();
    expect(refresh).toHaveBeenCalledTimes(1);
    release();
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    await expect(third).resolves.toBe(true);
    expect(refresher.lastSyncedAt).not.toBeNull();
  });

  it("skips non-forced triggers inside the minimum gap (focus+visibility double fire)", async () => {
    let clock = 1_000_000;
    const refresh = vi.fn(async () => undefined);
    const refresher = createLiveRefresher(refresh, { minGapMs: 1500, now: () => clock });
    await expect(refresher.trigger(true)).resolves.toBe(true);
    clock += 400;
    await expect(refresher.trigger()).resolves.toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    clock += 2000;
    await expect(refresher.trigger()).resolves.toBe(true);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("forced trigger bypasses the gap but not an in-flight refresh", async () => {
    const refresh = vi.fn(async () => undefined);
    const refresher = createLiveRefresher(refresh, { minGapMs: 60_000 });
    await refresher.trigger(true);
    await expect(refresher.trigger(true)).resolves.toBe(true);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("a failed refresh does not update lastSyncedAt and the next trigger retries", async () => {
    const refresh = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);
    const refresher = createLiveRefresher(refresh, { minGapMs: 0 });
    await expect(refresher.trigger(true)).resolves.toBe(false);
    expect(refresher.lastSyncedAt).toBeNull();
    await expect(refresher.trigger(true)).resolves.toBe(true);
    expect(refresher.lastSyncedAt).not.toBeNull();
  });
});
