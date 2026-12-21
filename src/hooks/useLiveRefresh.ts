import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Cross-device live refresh.
 *
 * Cashier terminals authenticate to Supabase with the anon key + a terminal
 * token checked inside RPCs, so Postgres Changes (Realtime) cannot be used
 * without weakening RLS. Instead every shared surface polls on a short
 * interval while visible, and refreshes immediately on focus / tab-visible /
 * back-online. Polling pauses while the tab is hidden (battery + free-tier
 * request budget) and in-flight requests are deduped so overlapping
 * triggers never stack.
 */

export interface LiveRefresher {
  /** Run the refresh unless one is in flight or the last run was very recent. */
  trigger: (force?: boolean) => Promise<boolean>;
  readonly inFlight: boolean;
  readonly lastSyncedAt: number | null;
}

export function createLiveRefresher(
  refresh: () => Promise<void>,
  options: { minGapMs?: number; now?: () => number; onSynced?: (at: number) => void } = {}
): LiveRefresher {
  const minGapMs = options.minGapMs ?? 1500;
  const now = options.now ?? Date.now;
  let inFlight: Promise<boolean> | null = null;
  let lastSyncedAt: number | null = null;
  let lastStartedAt = 0;

  const trigger = (force = false): Promise<boolean> => {
    if (inFlight) return inFlight;
    const startedAt = now();
    if (!force && lastStartedAt && startedAt - lastStartedAt < minGapMs) {
      return Promise.resolve(false);
    }
    lastStartedAt = startedAt;
    inFlight = (async () => {
      try {
        await refresh();
        lastSyncedAt = now();
        options.onSynced?.(lastSyncedAt);
        return true;
      } catch {
        return false;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };

  return {
    trigger,
    get inFlight() {
      return inFlight !== null;
    },
    get lastSyncedAt() {
      return lastSyncedAt;
    }
  };
}

export interface UseLiveRefreshOptions {
  intervalMs: number;
  enabled?: boolean;
  /** Run once when enabled/deps change. Default true. */
  runImmediately?: boolean;
  /**
   * Track syncing/lastSyncedAt in state for display. Default false: most
   * pollers never show status, and state updates re-render the whole
   * caller tree 2-3x per poll for nothing.
   */
  trackStatus?: boolean;
}

export function useLiveRefresh(refresh: () => Promise<void>, options: UseLiveRefreshOptions) {
  const { intervalMs, enabled = true, runImmediately = true, trackStatus = false } = options;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [syncing, setSyncing] = useState(false);
  const refresherRef = useRef<LiveRefresher | null>(null);
  if (!refresherRef.current) {
    refresherRef.current = createLiveRefresher(() => refreshRef.current(), {
      onSynced: trackStatus ? (at) => setLastSyncedAt(at) : undefined
    });
  }

  const refreshNow = useCallback(async (force = true) => {
    if (trackStatus) setSyncing(true);
    try {
      return await refresherRef.current!.trigger(force);
    } finally {
      if (trackStatus) setSyncing(false);
    }
  }, [trackStatus]);

  useEffect(() => {
    if (!enabled) return;
    const refresher = refresherRef.current!;
    let disposed = false;
    const run = (force = false) => {
      if (disposed || document.visibilityState === "hidden") return;
      // Never clobber in-progress form edits (reconciliation amounts,
      // product forms, notes) with a background poll.
      const active = document.activeElement;
      if (!force && active && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName)) return;
      if (trackStatus) setSyncing(true);
      void refresher.trigger(force).finally(() => {
        if (!disposed && trackStatus) setSyncing(false);
      });
    };
    if (runImmediately) run(true);
    const timer = window.setInterval(() => run(), intervalMs);
    const onFocus = () => run();
    const onVisibility = () => {
      if (document.visibilityState === "visible") run();
    };
    const onOnline = () => run(true);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, intervalMs, runImmediately, trackStatus]);

  return { lastSyncedAt, syncing, refreshNow };
}

/** "12:03:45" style clock for the last-synced indicator (Asia/Yangon). */
const syncedTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
  timeZone: "Asia/Yangon"
});

export function formatSyncedTime(at: number | null): string {
  if (!at) return "";
  return syncedTimeFormatter.format(new Date(at));
}
