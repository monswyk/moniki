import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { EffectivePreferences, Preferences } from '../shared/preferences/schema';
import { api } from './api/client';
import { useAuthMe } from './auth';
import { readItem, STORAGE_KEYS, writeItem } from './storage';

/**
 * Theme handling (cards U2/U3, docs/spec/design/README.md §Themes). Eight
 * themes with identical roles are applied through `<html data-theme="<id>">`;
 * tokens.css carries one block per id. Two modes: an explicit theme, or
 * "follow system" which tracks `prefers-color-scheme` and switches between
 * the last chosen light and dark theme (defaults `monikihell` / `moniki`).
 *
 * Card U3 moved the source of truth to the server: `ThemeProvider` loads the
 * effective preferences after login (user value → tenant default → built-in)
 * and writes user changes through `preferences.update`. localStorage stays
 * exactly for the fast first paint (main.tsx) and as the offline copy.
 * Every component below the provider shares the single provider state;
 * `useTheme()` outside it (login page, isolated tests) keeps the U2
 * local-only behaviour, which only mirrors onto localStorage.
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

/** Server shapes of `preferences.get` / `preferences.update` (card U3). */
export interface PreferencesResponse {
  preferences: Preferences;
  tenantSettings: Preferences;
  effective: EffectivePreferences;
}

/** Sends the full local choice set (mode + theme + polarity pair) upstream;
 * the server merges it over the stored preferences. */
export function toServerPreferences(preference: ThemePreference): Preferences {
  return {
    theme: preference.theme,
    followSystem: preference.mode === 'system',
    lightTheme: preference.lightTheme,
    darkTheme: preference.darkTheme,
  };
}

/** Mapping the server's effective values back into a local preference. */
export function fromEffective(effective: EffectivePreferences): ThemePreference {
  return {
    mode: effective.followSystem ? 'system' : 'manual',
    theme: effective.theme,
    lightTheme: effective.lightTheme,
    darkTheme: effective.darkTheme,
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
  /**
   * Card E2 («use the default» on the account page): deletes the personal
   * theme keys so the tenant/instance default applies again — the server
   * answer's effective theme is painted immediately. Rejects when the
   * server call fails; outside a logged-in provider it only resets the
   * local preference.
   */
  clearThemeChoice: () => Promise<void>;
  /**
   * Tile selection in the settings picker (card U8). With follow system off
   * this is the same explicit choice `setTheme` records. With follow system
   * on the click only defines the theme of its own polarity for the OS
   * switch (a dark tile sets `darkTheme`, a light tile sets `lightTheme`)
   * and keeps following.
   */
  selectTheme: (theme: ThemeId) => void;
}

/**
 * Local theme state without any server coupling: media tracking, painting
 * `<html data-theme>`, localStorage persistence. This is the whole
 * implementation outside the provider (U2 semantics) and the inner core of
 * the provider below, which only adds the server round-trips.
 */
function useLocalThemeController(
  onChange?: (preference: ThemePreference) => void,
  active = true,
): {
  controller: ThemeController;
  /** Applies a server-provided preference without triggering `onChange` —
   * applying the server's answer must never write back to the server. */
  applyExternal: (preference: ThemePreference) => void;
} {
  const [preference, setPreference] = useState<ThemePreference>(readThemePreference);
  const [prefersDark, setPrefersDark] = useState(systemPrefersDark);

  useEffect(() => {
    if (!active) {
      return;
    }
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    setPrefersDark(media.matches);
    const listener = (event: MediaQueryListEvent) => setPrefersDark(event.matches);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }, [active]);

  const theme = resolveTheme(preference, prefersDark);
  useEffect(() => {
    if (!active) {
      // Inside the provider the provider instance owns localStorage and the
      // `<html data-theme>` paint; an idle fallback must never race it.
      return;
    }
    writeThemePreference(preference);
    document.documentElement.dataset.theme = theme;
  }, [active, preference, theme]);

  const change = (next: ThemePreference): void => {
    setPreference(next);
    onChange?.(next);
  };

  return {
    controller: {
      theme,
      preference,
      prefersDark,
      setTheme: (next) => change(preferenceWithChoice(preference, next)),
      toggleTheme: () =>
        change(
          preferenceWithChoice(
            preference,
            isDarkTheme(resolveTheme(preference, prefersDark))
              ? preference.lightTheme
              : preference.darkTheme,
          ),
        ),
      setFollowSystem: (follow) => change({ ...preference, mode: follow ? 'system' : 'manual' }),
      clearThemeChoice: () => {
        change(DEFAULT_THEME_PREFERENCE);
        return Promise.resolve();
      },
      selectTheme: (next) =>
        change(
          preference.mode === 'system'
            ? {
                ...preference,
                theme: next,
                lightTheme: isDarkTheme(next) ? preference.lightTheme : next,
                darkTheme: isDarkTheme(next) ? next : preference.darkTheme,
              }
            : preferenceWithChoice(preference, next),
        ),
    },
    applyExternal: (next) => setPreference(next),
  };
}

/** Query key of the preferences query; the tenant is part of it because the
 * tenant defaults are part of the answer. */
export function preferencesQueryKey(
  tenantKey: string | null,
): readonly ['preferences', string | null] {
  return ['preferences', tenantKey] as const;
}

/** Query hook over `preferences.get`; only useful for a signed-in caller. */
export function usePreferences(enabled: boolean) {
  const me = useAuthMe();
  return useQuery({
    queryKey: preferencesQueryKey(me.data?.tenant?.key ?? null),
    queryFn: () => api<PreferencesResponse>('/api/me/preferences'),
    enabled,
    retry: false,
    staleTime: 30_000,
  });
}

/** Provider state shared by every `useTheme()` consumer below it. */
const ThemeControllerContext = createContext<ThemeController | null>(null);

/**
 * Mounted once in `main.tsx`: after login it loads the effective
 * preferences (user → tenant default → built-in), applies them, and PUTs
 * every user change through `preferences.update`. Children render
 * immediately — the localStorage value painted by main.tsx is the first
 * frame and the server answer replaces it when it arrives.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const me = useAuthMe();
  const signedIn = me.data !== undefined;
  const preferences = usePreferences(signedIn);
  // The server answer is applied exactly once per provider lifetime; after
  // that the user's own choices own the state (re-applying on refetch would
  // silently revert clicks). `dirtyRef` covers the race where the user
  // already clicked while the first response was still in flight.
  const appliedRef = useRef(false);
  const dirtyRef = useRef(false);

  const syncToServer = (next: ThemePreference): void => {
    dirtyRef.current = true;
    if (!signedIn) {
      return;
    }
    // localStorage already holds the change (fast first paint on the next
    // load); a failing PUT (offline, server error) stays silent here — the
    // settings cards will surface write errors when they own this UI.
    void api<PreferencesResponse>('/api/me/preferences', {
      method: 'PUT',
      body: toServerPreferences(next),
    }).catch(() => undefined);
  };

  const { controller, applyExternal } = useLocalThemeController(syncToServer);

  // Card E2 "use the default": deletes the personal theme keys with null
  // values (mergeDefined deletes them, card E2) and paints the answer's
  // effective theme right away — a reset is as immediate as a tile pick.
  const clearThemeChoice = (): Promise<void> => {
    if (!signedIn) {
      return controller.clearThemeChoice();
    }
    dirtyRef.current = true;
    appliedRef.current = true;
    return api<PreferencesResponse>('/api/me/preferences', {
      method: 'PUT',
      body: { theme: null, followSystem: null, lightTheme: null, darkTheme: null },
    }).then((response) => {
      applyExternal(fromEffective(response.effective));
    });
  };

  const effective = preferences.data?.effective;
  useEffect(() => {
    if (effective === undefined || appliedRef.current) {
      return;
    }
    appliedRef.current = true;
    if (!dirtyRef.current) {
      applyExternal(fromEffective(effective));
    }
  }, [effective, applyExternal]);

  return (
    <ThemeControllerContext.Provider value={{ ...controller, clearThemeChoice }}>
      {children}
    </ThemeControllerContext.Provider>
  );
}

/**
 * The theme controller for the React tree. Inside `ThemeProvider` every
 * consumer shares the one server-backed provider state (card U3); mounted
 * outside the provider (login page, isolated tests) it falls back to the U2
 * local-only behaviour so a component tree without the provider still works.
 */
export function useTheme(): ThemeController {
  const context = useContext(ThemeControllerContext);
  // The fallback instance only runs its effects outside the provider; inside
  // it stays idle (hook order stays unconditional for React's rules).
  const { controller } = useLocalThemeController(undefined, context === null);
  return context ?? controller;
}
