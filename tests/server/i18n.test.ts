import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getT, resolveLocale, supportedLocales } from '../../src/server/i18n.js';

const enCommon = JSON.parse(
  readFileSync(new URL('../../locales/en/common.json', import.meta.url), 'utf8'),
) as { appName: string };

const enErrors = JSON.parse(
  readFileSync(new URL('../../locales/en/errors.json', import.meta.url), 'utf8'),
) as {
  internal: string;
  notFound: string;
  validation: string;
  unauthorized: string;
  forbidden: string;
};

describe('supportedLocales', () => {
  it('lists exactly the core language until add-ons are installed', () => {
    expect(supportedLocales).toEqual(['en']);
  });
});

describe('getT', () => {
  it('translates namespaced keys from locales/en', () => {
    expect(getT()('errors:notFound')).toBe(enErrors.notFound);
    expect(getT('en')('common:appName')).toBe(enCommon.appName);
  });

  it('falls back to the core language for unknown locales', () => {
    expect(getT('de')('errors:internal')).toBe(enErrors.internal);
  });
});

describe('resolveLocale', () => {
  it('returns the default when nothing is given', () => {
    expect(resolveLocale()).toBe('en');
  });

  it('accepts the user setting when the language is loaded', () => {
    expect(resolveLocale('en')).toBe('en');
  });

  it('ignores a user setting for a language that is not loaded', () => {
    expect(resolveLocale('de')).toBe('en');
    expect(resolveLocale('de', 'en')).toBe('en');
  });

  it('matches Accept-Language tags exactly and by primary subtag', () => {
    expect(resolveLocale(undefined, 'en')).toBe('en');
    expect(resolveLocale(undefined, 'en-US')).toBe('en');
    expect(resolveLocale(undefined, 'en_US')).toBe('en');
  });

  it('walks Accept-Language by q value and skips unloaded languages', () => {
    expect(resolveLocale(undefined, 'de-CH,de;q=0.9,en-US;q=0.8,en;q=0.7')).toBe('en');
    expect(resolveLocale(undefined, 'de;q=1.0,fr;q=0.9')).toBe('en');
    expect(resolveLocale(undefined, 'en;q=0.1,de;q=1.0')).toBe('en');
  });

  it('ignores malformed header entries and q=0', () => {
    expect(resolveLocale(undefined, 'en;q=0')).toBe('en');
    expect(resolveLocale(undefined, '!!!;q=1,en;q=0.5')).toBe('en');
    expect(resolveLocale(undefined, '')).toBe('en');
  });
});
