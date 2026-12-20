import { supabase } from "./supabase";

/**
 * Free-tier client error beacon (Batch S2 observability).
 *
 * Reports uncaught errors to the `report_client_error` Supabase RPC, which
 * stores them in `client_error_reports` (size-capped, rate-limited,
 * deduped server-side). The RPC lives on the existing *.supabase.co origin,
 * so the strict CSP connect-src needs no change and no third-party
 * analytics/error service (or paid signup) is involved.
 *
 * Privacy: no PII or secrets are sent. Messages/stacks are sanitized
 * (emails, long digit runs such as phone numbers, JWT-shaped tokens and
 * URL query strings are stripped) and truncated; only the page path (no
 * query) and a truncated user agent accompany the report.
 *
 * Fail-silent by design: every path is wrapped so reporting can never
 * break the till, including before the S2 migration is applied (the RPC
 * simply does not exist yet and the error is swallowed).
 */

export type ErrorBeaconSource = "window" | "unhandledrejection" | "panel";

export interface ClientErrorPayload {
  target_store_id: string | null;
  error_source: ErrorBeaconSource;
  error_message: string;
  error_stack: string | null;
  error_page_path: string | null;
  error_user_agent: string | null;
  error_fingerprint: string;
}

const MAX_MESSAGE_LENGTH = 500;
const MAX_STACK_LENGTH = 4000;
const DEDUPE_WINDOW_MS = 60_000;
const MAX_REPORTS_PER_MINUTE = 10;

let beaconStoreId: string | null = null;
let handlersInstalled = false;
const recentFingerprints = new Map<string, number>();
let reportTimestamps: number[] = [];

/** App sets this once the active shop is known; null = platform-level. */
export function setErrorBeaconStoreId(storeId: string | null | undefined) {
  beaconStoreId =
    storeId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(storeId)
      ? storeId
      : null;
}

/** Strip anything that looks like PII or a secret from free-text errors. */
export function sanitizeErrorText(value: string, maxLength: number): string {
  return value
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, "[token]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/([?&](?:token|key|secret|password|pin)=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/\b\d{7,}\b/g, "[number]")
    .slice(0, maxLength);
}

/** Stable, non-cryptographic fingerprint for dedupe (source + message). */
export function errorFingerprint(source: string, message: string): string {
  const input = `${source}:${message.slice(0, 200)}`;
  let hash = 5381;
  for (let index = 0; index < input.length; index += 1) {
    hash = ((hash << 5) + hash + input.charCodeAt(index)) >>> 0;
  }
  return `fp-${hash.toString(36)}`;
}

export function buildClientErrorPayload(
  source: ErrorBeaconSource,
  error: unknown,
  context: { storeId?: string | null; pagePath?: string | null; userAgent?: string | null } = {}
): ClientErrorPayload {
  const rawMessage =
    error instanceof Error
      ? error.message || error.name
      : typeof error === "string"
        ? error
        : "Unknown client error";
  const message = sanitizeErrorText(rawMessage, MAX_MESSAGE_LENGTH) || "Unknown client error";
  const rawStack = error instanceof Error ? error.stack : undefined;
  return {
    target_store_id: context.storeId ?? beaconStoreId,
    error_source: source,
    error_message: message,
    error_stack: rawStack ? sanitizeErrorText(rawStack, MAX_STACK_LENGTH) : null,
    // Path only — query strings can carry tokens/ids.
    error_page_path: context.pagePath
      ? sanitizeErrorText(context.pagePath.split("?")[0], 300)
      : null,
    error_user_agent: context.userAgent ? context.userAgent.slice(0, 300) : null,
    error_fingerprint: errorFingerprint(source, message)
  };
}

/** Client-side dedupe + throttle so a crash loop cannot flood the RPC. */
export function shouldReport(fingerprint: string, now = Date.now()): boolean {
  const lastSeen = recentFingerprints.get(fingerprint);
  if (lastSeen !== undefined && now - lastSeen < DEDUPE_WINDOW_MS) {
    return false;
  }
  reportTimestamps = reportTimestamps.filter((stamp) => now - stamp < 60_000);
  if (reportTimestamps.length >= MAX_REPORTS_PER_MINUTE) {
    return false;
  }
  recentFingerprints.set(fingerprint, now);
  reportTimestamps.push(now);
  return true;
}

/** Test hook: forget dedupe/throttle state. */
export function resetErrorBeaconState() {
  recentFingerprints.clear();
  reportTimestamps = [];
  beaconStoreId = null;
}

export async function reportClientError(
  source: ErrorBeaconSource,
  error: unknown
): Promise<void> {
  try {
    if (!supabase) return;
    const payload = buildClientErrorPayload(source, error, {
      pagePath: typeof window !== "undefined" ? window.location.pathname : null,
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null
    });
    if (!shouldReport(payload.error_fingerprint)) return;
    // Fire-and-forget; a missing RPC (pre-migration) or offline terminal
    // must never surface to the cashier.
    await supabase.rpc("report_client_error", payload);
  } catch {
    // Fail-silent: observability must never break selling.
  }
}

/** Install global handlers once. Safe to call in demo/setup-error mode. */
export function installErrorBeacon() {
  if (handlersInstalled || typeof window === "undefined") return;
  handlersInstalled = true;
  window.addEventListener("error", (event) => {
    void reportClientError("window", event.error ?? event.message);
  });
  window.addEventListener("unhandledrejection", (event) => {
    void reportClientError("unhandledrejection", event.reason);
  });
}
