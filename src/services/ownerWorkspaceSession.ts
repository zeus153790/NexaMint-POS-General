const OWNER_WORKSPACE_KEY = "nexamint-owner-workspace-intent";

function canUseSessionStorage() {
  return typeof window !== "undefined" && typeof window.sessionStorage !== "undefined";
}

export function rememberOwnerWorkspace(clientId: string) {
  if (!canUseSessionStorage() || !clientId) return;
  window.sessionStorage.setItem(OWNER_WORKSPACE_KEY, clientId);
}

export function getRememberedOwnerWorkspace() {
  if (!canUseSessionStorage()) return "";
  return window.sessionStorage.getItem(OWNER_WORKSPACE_KEY) ?? "";
}

export function clearRememberedOwnerWorkspace() {
  if (canUseSessionStorage()) {
    window.sessionStorage.removeItem(OWNER_WORKSPACE_KEY);
  }
}
