import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

/**
 * English source strings are bundled at build time from the repository's
 * `locales/en/*.json` (docs/spec/07: English is the only core language).
 * Eager globbing inlines every namespace into the bundle; the relative path
 * reaches the locales directory above the Vite root (src/web).
 */
const localeModules = import.meta.glob('../../locales/en/*.json', {
  eager: true,
}) as Record<string, { default: Record<string, unknown> }>;

function coreResources(): Record<string, Record<string, unknown>> {
  const namespaces: Record<string, Record<string, unknown>> = {};
  for (const [path, module] of Object.entries(localeModules)) {
    const file = path.split('/').pop() ?? '';
    const namespace = file.replace(/\.json$/, '');
    if (namespace.length > 0) {
      namespaces[namespace] = module.default;
    }
  }
  return namespaces;
}

/** Initializes the shared i18next instance once (tests import it repeatedly). */
export function initWebI18n(): typeof i18n {
  if (!i18n.isInitialized) {
    void i18n.use(initReactI18next).init({
      resources: { en: coreResources() },
      lng: 'en',
      fallbackLng: 'en',
      defaultNS: 'common',
      interpolation: { escapeValue: false },
    });
  }
  return i18n;
}

/** The first value that is a non-empty string; `null`/`undefined`/`''` unset. */
function firstSet(values: (string | null | undefined)[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/** Spec 07 language order (card E1): user setting, else instance default,
 * else browser, else English. Empty values count as unset, so an instance
 * default of `null` ("browser default") falls through to the browser. */
export function resolveWebLanguage(
  userLocale?: string,
  instanceDefault?: string | null,
  browserLanguage?: string,
): string {
  return firstSet([userLocale, instanceDefault, browserLanguage]) ?? 'en';
}

/** Applies the user's language after `auth.me` resolved; no-op-safe before.
 * `instanceDefault` is the instance-wide fallback (card E1); one-argument
 * calls keep the pre-E1 user > browser > English behaviour. */
export function applyLanguage(
  userLocale?: string,
  instanceDefault?: string | null,
): Promise<unknown> {
  const browser = typeof navigator === 'undefined' ? undefined : navigator.language;
  return i18n.changeLanguage(resolveWebLanguage(userLocale, instanceDefault, browser));
}

/** Payload of GET /api/locales (addons, card E1): language -> namespace ->
 * resource bag, wrapped by the server in a `resources` key (a bare bag is
 * accepted as well). */
interface LocalePayload {
  resources?: Record<string, unknown>;
}

/**
 * Merges the addon locale resources into the running i18next instance.
 * Every namespace answers with `addResourceBundle(..., deep, no-overwrite)`,
 * so core strings always win. All failures (no fetch, network error, non-OK
 * answer, malformed body) are swallowed — the UI keeps the core bundle.
 * Safe to call before `initWebI18n` (it initializes first).
 */
export async function loadAddonLocaleResources(): Promise<void> {
  initWebI18n();
  if (typeof fetch !== 'function') {
    return;
  }
  let payload: unknown = null;
  try {
    const response = await fetch('/api/locales', { credentials: 'include' });
    if (!response.ok) {
      return;
    }
    payload = await response.json();
  } catch {
    return;
  }
  const unwrapped =
    typeof payload === 'object' && payload !== null && 'resources' in payload
      ? (payload as LocalePayload).resources
      : payload;
  if (typeof unwrapped !== 'object' || unwrapped === null) {
    return;
  }
  for (const [language, namespaces] of Object.entries(unwrapped)) {
    if (typeof namespaces !== 'object' || namespaces === null) {
      continue;
    }
    for (const [namespace, resources] of Object.entries(namespaces)) {
      if (typeof resources === 'object' && resources !== null) {
        i18n.addResourceBundle(
          language,
          namespace,
          resources as Record<string, unknown>,
          true,
          false,
        );
      }
    }
  }
}
