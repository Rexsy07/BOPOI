export type AppTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'bopoi_theme_preference';
export const LEGACY_THEME_STORAGE_KEY = 'bopoi_theme';
export const DEFAULT_APP_THEME: AppTheme = 'dark';

export interface ThemeStorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem?: (key: string) => void;
}

export function clearLegacyThemeKey(
  storage: ThemeStorageLike | null | undefined,
  onWarn?: (stage: string, err: unknown) => void
): void {
  if (!storage || typeof storage.removeItem !== 'function') return;
  try {
    storage.removeItem(LEGACY_THEME_STORAGE_KEY);
  } catch (err) {
    onWarn?.('clear_legacy_theme', err);
  }
}

export function resolveInitialTheme(
  storage: ThemeStorageLike | null | undefined,
  onWarn?: (stage: string, err: unknown) => void
): AppTheme {
  clearLegacyThemeKey(storage, onWarn);
  if (!storage) return DEFAULT_APP_THEME;
  try {
    const saved = storage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') {
      return saved;
    }
  } catch (err) {
    onWarn?.('read_theme', err);
  }
  return DEFAULT_APP_THEME;
}

export function persistThemePreference(
  storage: ThemeStorageLike | null | undefined,
  theme: AppTheme,
  onWarn?: (stage: string, err: unknown) => void
): void {
  clearLegacyThemeKey(storage, onWarn);
  if (!storage) return;
  try {
    storage.setItem(THEME_STORAGE_KEY, theme);
  } catch (err) {
    onWarn?.('persist_theme', err);
  }
}

export function getThemeColorHex(theme: AppTheme): string {
  return theme === 'dark' ? '#09070D' : '#FAF9FC';
}
