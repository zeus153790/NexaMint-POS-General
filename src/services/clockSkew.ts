import { isSupabaseConfigured, supabase } from "./supabase";

/**
 * Device clock-skew detection (Silent Essentials audit, section 3).
 *
 * The server clamps sale createdAt outside [now-7d, now+15min], but a
 * terminal clock that is, say, 3 hours slow still misdates every sale
 * inside that window. At unlock we ask the server for its clock
 * (public.get_server_time, migration 20261220000001) and warn the cashier
 * when the device differs by more than 5 minutes, so the clock gets fixed
 * before the day's sales land in the wrong business date.
 *
 * Tolerant by design: before the migration is live the RPC does not exist,
 * and offline there is no answer at all. Both return null ("unknown") and
 * the UI stays silent; selling is never blocked on this check.
 */

export const CLOCK_SKEW_WARN_MS = 5 * 60 * 1000;

export interface ClockSkew {
  /** Server time minus device time. Positive: device clock is behind. */
  offsetMs: number;
  /** Whole minutes of skew, rounded, at least 1 when skewed. */
  skewMinutes: number;
  /** True when the device clock is ahead of the server. */
  deviceAhead: boolean;
}

/**
 * Pure skew computation. The request round-trip is split evenly: server
 * time is compared against the midpoint of the device timestamps taken
 * before and after the call, so network latency does not read as skew.
 */
export function computeClockSkew(
  serverTimeMs: number,
  clientBeforeMs: number,
  clientAfterMs: number
): ClockSkew | null {
  if (![serverTimeMs, clientBeforeMs, clientAfterMs].every(Number.isFinite)) {
    return null;
  }
  const clientMidpointMs = clientBeforeMs + (clientAfterMs - clientBeforeMs) / 2;
  const offsetMs = serverTimeMs - clientMidpointMs;
  if (Math.abs(offsetMs) <= CLOCK_SKEW_WARN_MS) {
    return null;
  }
  return {
    offsetMs,
    skewMinutes: Math.max(1, Math.round(Math.abs(offsetMs) / 60000)),
    deviceAhead: offsetMs < 0
  };
}

/**
 * Ask the server for its clock and return the skew when it exceeds the
 * warning threshold, otherwise null (in sync, offline, unconfigured, or
 * migration not applied yet).
 */
export async function checkClockSkew(): Promise<ClockSkew | null> {
  if (!isSupabaseConfigured || !supabase) {
    return null;
  }
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return null;
  }
  try {
    const clientBeforeMs = Date.now();
    const { data, error } = await supabase.rpc("get_server_time");
    const clientAfterMs = Date.now();
    if (error || !data) {
      return null;
    }
    const serverTimeMs = Date.parse(String(data));
    return computeClockSkew(serverTimeMs, clientBeforeMs, clientAfterMs);
  } catch {
    return null;
  }
}
