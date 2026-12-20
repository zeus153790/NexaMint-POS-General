import type { StringKey, Translator } from "../i18n/strings";

/**
 * Map known English service/server error messages to dictionary keys so
 * owner panels speak Burmese even when the RPC raises English (U3).
 * Unknown messages pass through unchanged — hiding a real server error
 * behind a generic line would make support impossible.
 */
const PATTERNS: Array<{ match: RegExp; key: StringKey }> = [
  { match: /only the shop owner|owner access|platform admin access/i, key: "errors.ownerOnly" },
  { match: /does not belong to this|not found in this shop|was not found/i, key: "errors.notInShop" },
  { match: /duplicate|already exists|unique/i, key: "errors.duplicate" },
  { match: /temporarily locked|pin.*locked/i, key: "errors.pinLocked" },
  { match: /session is invalid|session.*expired|sign in again/i, key: "errors.sessionExpired" },
  { match: /not configured|valid supabase|provision/i, key: "errors.notConnected" },
  { match: /could not find the function|apply the .*migration/i, key: "errors.migrationNeeded" },
  { match: /expired stock|expired.*cannot be sold/i, key: "errors.expiredStock" },
  { match: /insufficient|not enough stock|only .* available/i, key: "errors.insufficientStock" },
  { match: /network|fetch failed|failed to fetch|offline/i, key: "errors.network" },
  { match: /required|must be|greater than zero|invalid/i, key: "errors.invalidInput" }
];

export function localizeServiceError(t: Translator, message: string | undefined): string | undefined {
  if (!message) return undefined;
  for (const { match, key } of PATTERNS) {
    if (match.test(message)) return t(key);
  }
  return message;
}
