import { useEffect, useState } from 'react';
import { readItem, STORAGE_KEYS, writeItem } from './storage';

/**
 * Theme handling (card U2, docs/spec/design/README.md §Themes). Eight themes
 * with identical roles are applied through `<html data-theme="<id>">`;
 * tokens.css carries one block per id. Two modes: an explicit theme, or
 * "follow system" which tracks `prefers-color-scheme` and switches between
 * the last chosen light and dark theme (defaults `monikihell` / `moniki`).
 * Preferences persist in localStorage until card U3 provides server-side
 * settings.
 */
export type ThemeId =
  'moniki' | 'fjord' | 'mitternacht' | 'kupfer' | 'monikihell' | 'salbei' | 'sand' | 'lavendel';

/** Dark first, then light — the picker order from README §Themes. */
export const THEME_IDS: readonly ThemeId[] = [
  'moniki',
  'fjord',
  'mitternacht',
  'kupfer',
  'monikihell',
  'salbei',
  'sand',
  'lavendel',
];

const DARK_THEME_IDS: readonly ThemeId[] = ['moniki', 'fjord', 'mitternacht', 'kupfer'];

export const DEFAULT_LIGHT_THEME: ThemeId = 'monikihell';
export const DEFAULT_DARK_THEME: ThemeId = 'moniki';

export function isDarkTheme(id: ThemeId): boolean {
  return DARK_THEME_IDS.includes(id);
}

export interface ThemePreference {
  /** 'system' follows prefers-color-scheme, 'manual' pins `theme`. */
  mode: 'system' | 'manual';
  /** Explicitly chosen theme (used when mode is 'manual'). */
  theme: ThemeId;
  /** Last chosen light theme (system mode uses it when the OS is light). */
  lightTheme: ThemeId;
  /** Last chosen dark theme (system mode uses it when the OS is dark). */
  darkTheme: ThemeId;
}

export const DEFAULT_THEME_PREFERENCE: ThemePreference = {
  mode: 'system',
  theme: DEFAULT_LIGHT_THEME,
  lightTheme: DEFAULT_LIGHT_THEME,
  darkTheme: DEFAULT_DARK_THEME,
};

function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && (THEME_IDS as readonly string[]).includes(value);
}

/** Pure resolution so tests can drive the media state directly. */
export function resolveTheme(preference: ThemePreference, prefersDark: boolean): ThemeId {
  if (preference.mode === 'manual') {
    return preference.theme;
  }
  return prefersDark ? preference.darkTheme : preference.lightTheme;
}

/** Reading `prefers-color-scheme` (false when matchMedia is unavailable). */
export function systemPrefersDark(): boolean {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches === true;
}

/**
 * Stored preference from localStorage (`moniki.theme`), tolerant to missing
 * or broken values — storage can throw and U1-era junk may still sit there.
 */
export function readThemePreference(): ThemePreference {
  const raw = readItem(STORAGE_KEYS.theme);
  if (raw === null) {
    return DEFAULT_THEME_PREFERENCE;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return DEFAULT_THEME_PREFERENCE;
    }
    const record = parsed as Record<string, unknown>;
    if (!isThemeId(record.theme) || !isThemeId(record.lightTheme) || !isThemeId(record.darkTheme)) {
      return DEFAULT_THEME_PREFERENCE;
    }
    return {
      mode: record.mode === 'manual' ? 'manual' : 'system',
      theme: record.theme,
      lightTheme: record.lightTheme,
      darkTheme: record.darkTheme,
    };
  } catch {
    return DEFAULT_THEME_PREFERENCE;
  }
}

export function writeThemePreference(preference: ThemePreference): void {
  writeItem(STORAGE_KEYS.theme, JSON.stringify(preference));
}

/** Mirrors the resolved theme on `<html data-theme=…>`. */
export function applyTheme(preference: ThemePreference): void {
  document.documentElement.dataset.theme = resolveTheme(preference, systemPrefersDark());
}

/**
 * Applying an explicit theme also records it as the last chosen theme of its
 * polarity, so "follow system" keeps switching between the current pair.
 */
export function preferenceWithChoice(preference: ThemePreference, theme: ThemeId): ThemePreference {
  return {
    mode: 'manual',
    theme,
    lightTheme: isDarkTheme(theme) ? preference.lightTheme : theme,
    darkTheme: isDarkTheme(theme) ? theme : preference.darkTheme,
  };
}

/** Theme state and actions for the React tree (later cards build on this). */
export interface ThemeController {
  /** Theme id currently painted on `<html>`. */
  theme: ThemeId;
  preference: ThemePreference;
  prefersDark: boolean;
  setTheme: (theme: ThemeId) => void;
  /** Switch between the current light and dark theme (header moon button). */
  toggleTheme: () => void;
  setFollowSystem: (follow: boolean) => void;
}

export function useTheme(): ThemeController {
  const [preference, setPreference] = useState<ThemePreference>(readThemePreference);
  const [prefersDark, setPrefersDark] = useState(systemPrefersDark);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    setPrefersDark(media.matches);
    const listener = (event: MediaQueryListEvent) => setPrefersDark(event.matches);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }, []);

  const theme = resolveTheme(preference, prefersDark);
  useEffect(() => {
    writeThemePreference(preference);
    document.documentElement.dataset.theme = theme;
  }, [preference, theme]);

  return {
    theme,
    preference,
    prefersDark,
    setTheme: (next) => setPreference((current) => preferenceWithChoice(current, next)),
    toggleTheme: () =>
      setPreference((current) => {
        const active = resolveTheme(current, prefersDark);
        return preferenceWithChoice(
          current,
          isDarkTheme(active) ? current.lightTheme : current.darkTheme,
        );
      }),
    setFollowSystem: (follow) =>
      setPreference((current) => ({ ...current, mode: follow ? 'system' : 'manual' })),
  };
}
