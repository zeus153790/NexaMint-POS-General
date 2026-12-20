export type PosTheme = "glass" | "classic";

export const THEME_STORAGE_KEY = "nexamint-pos-theme";
export const DEFAULT_THEME: PosTheme = "glass";

export function resolveTheme(value: string | null | undefined): PosTheme {
  return value === "classic" ? "classic" : "glass";
}

export function loadTheme(): PosTheme {
  try {
    return resolveTheme(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_THEME;
  }
}

export function applyTheme(theme: PosTheme): void {
  document.documentElement.dataset.theme = theme;
}

export function saveTheme(theme: PosTheme): void {
  applyTheme(theme);
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Device-only preference; ignore private-mode storage failures.
  }
}

/** Apply the saved theme before first paint so there is no flash. */
export function initTheme(): PosTheme {
  const theme = loadTheme();
  applyTheme(theme);
  return theme;
}
