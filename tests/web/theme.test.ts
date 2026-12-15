// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// Side effect: installs the storage polyfill this project's jsdom lacks
// (same shim the render helpers rely on).
import './helpers';
import { STORAGE_KEYS } from '../../src/web/storage';
import {
  applyTheme,
  DEFAULT_THEME_PREFERENCE,
  isDarkTheme,
  preferenceWithChoice,
  readThemePreference,
  resolveTheme,
  systemPrefersDark,
  useTheme,
  type ThemeId,
} from '../../src/web/theme';

/** Controllable `prefers-color-scheme: dark` for the module and the hook. */
let dark = false;
const mediaListeners = new Set<(event: { matches: boolean }) => void>();

function installMatchMedia(): void {
  window.matchMedia = ((query: string) => ({
    matches: query === '(prefers-color-scheme: dark)' && dark,
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) =>
      void mediaListeners.add(listener),
    removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) =>
      void mediaListeners.delete(listener),
    addListener: (listener: (event: { matches: boolean }) => void) =>
      void mediaListeners.add(listener),
    removeListener: (listener: (event: { matches: boolean }) => void) =>
      void mediaListeners.delete(listener),
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

/** Flips the fake and notifies subscribed listeners like a real media change. */
function setSystemDark(value: boolean): void {
  dark = value;
  for (const listener of [...mediaListeners]) {
    listener({ matches: value });
  }
}

describe('theme resolution', () => {
  it('picks the dark theme when the system is dark and follow-system is on', () => {
    expect(resolveTheme(DEFAULT_THEME_PREFERENCE, true)).toBe('moniki');
  });

  it('picks the light theme when the system is light and follow-system is on', () => {
    expect(resolveTheme(DEFAULT_THEME_PREFERENCE, false)).toBe('monikihell');
  });

  it('ignores the system in manual mode', () => {
    const manual = { ...DEFAULT_THEME_PREFERENCE, mode: 'manual' as const, theme: 'sand' as const };
    expect(resolveTheme(manual, true)).toBe('sand');
  });

  it('applyTheme paints the dark default on <html> when matchMedia is dark', () => {
    installMatchMedia();
    setSystemDark(true);
    expect(systemPrefersDark()).toBe(true);
    applyTheme(DEFAULT_THEME_PREFERENCE);
    expect(document.documentElement.dataset.theme).toBe('moniki');
    setSystemDark(false);
    applyTheme(DEFAULT_THEME_PREFERENCE);
    expect(document.documentElement.dataset.theme).toBe('monikihell');
  });

  it('classifies the four dark themes', () => {
    const darkIds: ThemeId[] = ['moniki', 'fjord', 'mitternacht', 'kupfer'];
    const lightIds: ThemeId[] = ['monikihell', 'salbei', 'sand', 'lavendel'];
    for (const id of darkIds) {
      expect(isDarkTheme(id)).toBe(true);
    }
    for (const id of lightIds) {
      expect(isDarkTheme(id)).toBe(false);
    }
  });

  it('records an explicit choice as the last theme of its polarity', () => {
    const next = preferenceWithChoice(DEFAULT_THEME_PREFERENCE, 'kupfer');
    expect(next).toEqual({
      mode: 'manual',
      theme: 'kupfer',
      lightTheme: 'monikihell',
      darkTheme: 'kupfer',
    });
    const after = preferenceWithChoice(next, 'salbei');
    expect(after).toEqual({
      mode: 'manual',
      theme: 'salbei',
      lightTheme: 'salbei',
      darkTheme: 'kupfer',
    });
  });
});

describe('theme preference storage', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('falls back to the default on missing or broken storage', () => {
    expect(readThemePreference()).toEqual(DEFAULT_THEME_PREFERENCE);
    window.localStorage.setItem(STORAGE_KEYS.theme, 'not-json');
    expect(readThemePreference()).toEqual(DEFAULT_THEME_PREFERENCE);
    window.localStorage.setItem(
      STORAGE_KEYS.theme,
      JSON.stringify({ mode: 'manual', theme: 'nope' }),
    );
    expect(readThemePreference()).toEqual(DEFAULT_THEME_PREFERENCE);
  });

  it('reads back a stored preference', () => {
    const stored = { mode: 'manual', theme: 'fjord', lightTheme: 'sand', darkTheme: 'fjord' };
    window.localStorage.setItem(STORAGE_KEYS.theme, JSON.stringify(stored));
    expect(readThemePreference()).toEqual(stored);
  });
});

describe('useTheme hook', () => {
  beforeEach(() => {
    window.localStorage.clear();
    installMatchMedia();
    setSystemDark(false);
  });

  afterEach(() => {
    cleanup();
    mediaListeners.clear();
    window.localStorage.clear();
  });

  it('follows a dark system while follow-system is on', () => {
    setSystemDark(true);
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe('moniki');
  });

  it('toggles between the current light and dark theme and persists it', () => {
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe('monikihell');

    act(() => result.current.toggleTheme());
    expect(result.current.theme).toBe('moniki');
    expect(document.documentElement.dataset.theme).toBe('moniki');
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEYS.theme) ?? '{}')).toEqual({
      mode: 'manual',
      theme: 'moniki',
      lightTheme: 'monikihell',
      darkTheme: 'moniki',
    });

    act(() => result.current.toggleTheme());
    expect(result.current.theme).toBe('monikihell');
  });

  it('switches an explicit theme and keeps following the system afterwards', () => {
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setTheme('lavendel'));
    expect(result.current.theme).toBe('lavendel');

    act(() => result.current.setFollowSystem(true));
    act(() => setSystemDark(true));
    expect(result.current.theme).toBe('moniki');
    act(() => setSystemDark(false));
    expect(result.current.theme).toBe('lavendel');
  });

  it('a settings tile click defines only its own polarity while following', () => {
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe('monikihell');

    // Follow system is on and the OS is light: the dark click keeps
    // following and repaints nothing — it only defines the dark half.
    act(() => result.current.selectTheme('mitternacht'));
    expect(result.current.preference.mode).toBe('system');
    expect(result.current.theme).toBe('monikihell');
    act(() => setSystemDark(true));
    expect(result.current.theme).toBe('mitternacht');
    act(() => setSystemDark(false));
    expect(result.current.theme).toBe('monikihell');

    // The light click replaces the light half (and is what a light OS shows).
    act(() => result.current.selectTheme('sand'));
    expect(result.current.theme).toBe('sand');
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEYS.theme) ?? '{}')).toEqual({
      mode: 'system',
      theme: 'sand',
      lightTheme: 'sand',
      darkTheme: 'mitternacht',
    });
  });

  it('a manual tile click is the explicit choice setTheme records', () => {
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setFollowSystem(false));
    act(() => result.current.selectTheme('fjord'));
    expect(result.current.theme).toBe('fjord');
    expect(result.current.preference.mode).toBe('manual');
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEYS.theme) ?? '{}')).toEqual({
      mode: 'manual',
      theme: 'fjord',
      lightTheme: 'monikihell',
      darkTheme: 'fjord',
    });
  });
});
