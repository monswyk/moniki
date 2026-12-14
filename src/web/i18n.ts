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

/** Spec 07 language order: user setting, else browser, else English. */
export function resolveWebLanguage(userLocale?: string, browserLanguage?: string): string {
  return userLocale ?? browserLanguage ?? 'en';
}

/** Applies the user's language after `auth.me` resolved; no-op-safe before. */
export function applyLanguage(userLocale?: string): Promise<unknown> {
  const browser = typeof navigator === 'undefined' ? undefined : navigator.language;
  return i18n.changeLanguage(resolveWebLanguage(userLocale, browser));
}
