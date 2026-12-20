import { describe, expect, it } from "vitest";
import {
  SYNC_RETRY_BASE_MS,
  SYNC_RETRY_MAX_MS,
  nextSyncRetryDelayMs,
  syncResultNeedsRetry,
  type SyncResult
} from "./syncService";

function result(overrides: Partial<SyncResult> = {}): SyncResult {
  return {
    attempted: 0,
    synced: 0,
    failed: 0,
    deferred: 0,
    catalogAttempted: 0,
    catalogSynced: 0,
    catalogFailed: 0,
    ...overrides
  };
}

describe("nextSyncRetryDelayMs", () => {
  it("starts at 60s and doubles per consecutive failed round", () => {
    expect(nextSyncRetryDelayMs(1)).toBe(60_000);
    expect(nextSyncRetryDelayMs(2)).toBe(120_000);
    expect(nextSyncRetryDelayMs(3)).toBe(240_000);
  });

  it("caps at 5 minutes so poison entries retry rarely", () => {
    expect(nextSyncRetryDelayMs(4)).toBe(SYNC_RETRY_MAX_MS);
    expect(nextSyncRetryDelayMs(50)).toBe(SYNC_RETRY_MAX_MS);
  });

  it("treats zero/negative rounds as the first retry", () => {
    expect(nextSyncRetryDelayMs(0)).toBe(SYNC_RETRY_BASE_MS);
    expect(nextSyncRetryDelayMs(-3)).toBe(SYNC_RETRY_BASE_MS);
  });
});

describe("syncResultNeedsRetry", () => {
  it("retries when sales, catalog, or held orders failed", () => {
    expect(syncResultNeedsRetry(result({ failed: 1 }))).toBe(true);
    expect(syncResultNeedsRetry(result({ catalogFailed: 1 }))).toBe(true);
    expect(syncResultNeedsRetry(result({ openOrdersFailed: 1 }))).toBe(true);
  });

  it("does not retry a clean or merely deferred round", () => {
    expect(syncResultNeedsRetry(result({ synced: 3 }))).toBe(false);
    expect(syncResultNeedsRetry(result({ deferred: 2 }))).toBe(false);
    expect(syncResultNeedsRetry(result({ skippedReason: "no session" }))).toBe(false);
  });
});
