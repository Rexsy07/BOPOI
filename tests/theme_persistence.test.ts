import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_APP_THEME,
  LEGACY_THEME_STORAGE_KEY,
  THEME_STORAGE_KEY,
  getThemeColorHex,
  persistThemePreference,
  resolveInitialTheme,
  type ThemeStorageLike,
} from '../src/utils/themePreference.ts';
import { ALL_BOPOI_CACHE_KEYS } from '../src/utils/safeStorage.ts';

function createMemoryStorage(initial: Record<string, string> = {}): ThemeStorageLike & {
  snapshot: () => Record<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    snapshot: () => Object.fromEntries(map.entries()),
  };
}

describe('Theme default and persistence', () => {
  it('defaults to dark for a first-time visitor with empty storage', () => {
    const storage = createMemoryStorage();
    expect(resolveInitialTheme(storage)).toBe('dark');
    expect(DEFAULT_APP_THEME).toBe('dark');
    expect(getThemeColorHex('dark')).toBe('#09070D');
    // Does not force-write a preference until the user explicitly chooses
    expect(storage.snapshot()[THEME_STORAGE_KEY]).toBeUndefined();
  });

  it('ignores and cleans legacy auto-written light key so returning users load dark by default', () => {
    const storage = createMemoryStorage({
      [LEGACY_THEME_STORAGE_KEY]: 'light',
    });
    expect(resolveInitialTheme(storage)).toBe('dark');
    expect(storage.snapshot()[LEGACY_THEME_STORAGE_KEY]).toBeUndefined();
  });

  it('persists light once chosen and keeps loading light on repeated reloads until changed', () => {
    const storage = createMemoryStorage();
    expect(resolveInitialTheme(storage)).toBe('dark');

    // User switches to light
    persistThemePreference(storage, 'light');
    expect(storage.snapshot()[THEME_STORAGE_KEY]).toBe('light');
    expect(getThemeColorHex('light')).toBe('#FAF9FC');

    // Simulate multiple page reloads / fresh app mounts
    expect(resolveInitialTheme(storage)).toBe('light');
    expect(resolveInitialTheme(storage)).toBe('light');
    expect(resolveInitialTheme(storage)).toBe('light');
  });

  it('persists dark again once the user switches back from light to dark', () => {
    const storage = createMemoryStorage({
      [THEME_STORAGE_KEY]: 'light',
    });
    expect(resolveInitialTheme(storage)).toBe('light');

    // User switches back to dark
    persistThemePreference(storage, 'dark');
    expect(storage.snapshot()[THEME_STORAGE_KEY]).toBe('dark');

    // Subsequent reloads stay dark
    expect(resolveInitialTheme(storage)).toBe('dark');
    expect(resolveInitialTheme(storage)).toBe('dark');
  });

  it('falls back cleanly to dark on invalid values or storage access errors', () => {
    const invalidStorage = createMemoryStorage({
      [THEME_STORAGE_KEY]: 'sepia',
    });
    expect(resolveInitialTheme(invalidStorage)).toBe('dark');

    const warnings: string[] = [];
    const brokenStorage: ThemeStorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(resolveInitialTheme(brokenStorage, (stage) => warnings.push(stage))).toBe('dark');
    expect(warnings).toContain('read_theme');
  });

  it('does not erase user theme preference during cache cleanup', () => {
    expect(ALL_BOPOI_CACHE_KEYS).not.toContain(THEME_STORAGE_KEY);
  });

  it('sets dark class and pre-hydration theme script in index.html', () => {
    const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
    expect(html).toContain('<html lang="en" class="dark">');
    expect(html).toContain("localStorage.getItem('bopoi_theme_preference')");
    expect(html).toContain("localStorage.removeItem('bopoi_theme')");
    expect(html).toContain("userPref === 'light'");
  });
});
