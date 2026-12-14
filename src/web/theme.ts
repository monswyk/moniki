import { useEffect, useState } from 'react';
import { readItem, STORAGE_KEYS, writeItem } from './storage';

/** UI theme choice (docs/spec/09): system follows the OS, light/dark explicit. */
export type ThemeMode = 'light' | 'dark' | 'system';

const THEME_MODES: readonly ThemeMode[] = ['light', 'dark', 'system'];

function isThemeMode(value: unknown): value is ThemeMode {
  return THEME_MODES.includes(value as ThemeMode);
}

export function readStoredTheme(): ThemeMode {
  const stored = readItem(STORAGE_KEYS.theme);
  return isThemeMode(stored) ? stored : 'system';
}

/**
 * Persists the mode (try/catch) and mirrors it on `<html data-theme=…>`.
 * tokens.css applies system dark through a media rule guarded with
 * `:not([data-theme='light']):not([data-theme='dark'])`, so `system` (like a
 * missing attribute) follows the OS while light/dark are always explicit.
 */
export function applyTheme(mode: ThemeMode): void {
  writeItem(STORAGE_KEYS.theme, mode);
  document.documentElement.dataset.theme = mode;
}

/** Theme state for the React tree; applies and persists on every change. */
export function useTheme(): [ThemeMode, (mode: ThemeMode) => void] {
  const [mode, setMode] = useState<ThemeMode>(readStoredTheme);
  useEffect(() => {
    applyTheme(mode);
  }, [mode]);
  return [mode, setMode];
}
