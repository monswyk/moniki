import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_PREFERENCES,
  FONT_COMBO_IDS,
  THEME_IDS,
  fontComboSchema,
  mergeDefined,
  parseStoredJson,
  preferencesSchema,
  resolveEffectivePreferences,
  tenantSettingsSchema,
  themeIdSchema,
} from '../../src/shared/preferences/schema.js';

/**
 * Shared preference schemas (card U3): the theme/font vocabularies from
 * docs/spec/design/README.md, the tolerant JSON parsing and the effective
 * fallback chain (user → tenant default → built-in).
 */

describe('theme and font vocabularies', () => {
  it('carries the eight approved theme ids, dark first', () => {
    expect(THEME_IDS).toEqual([
      'moniki',
      'fjord',
      'mitternacht',
      'kupfer',
      'monikihell',
      'salbei',
      'sand',
      'lavendel',
    ]);
  });

  it('carries the ten approved font combination ids', () => {
    expect(FONT_COMBO_IDS).toHaveLength(10);
    expect(FONT_COMBO_IDS[0]).toBe('moniki');
    expect(FONT_COMBO_IDS).toContain('technisch');
  });

  it('accepts known theme ids and rejects unknown ones', () => {
    for (const id of THEME_IDS) {
      expect(themeIdSchema.safeParse(id).success).toBe(true);
    }
    expect(themeIdSchema.safeParse('monikihell ').success).toBe(false);
    expect(themeIdSchema.safeParse('neon').success).toBe(false);
  });

  it('accepts approved fonts and the custom:<id> shape only', () => {
    for (const id of FONT_COMBO_IDS) {
      expect(fontComboSchema.safeParse(id).success).toBe(true);
    }
    expect(fontComboSchema.safeParse('custom:firma-grotesk').success).toBe(true);
    expect(fontComboSchema.safeParse('custom:Firma_2024').success).toBe(true);
    expect(fontComboSchema.safeParse('custom:').success).toBe(false);
    expect(fontComboSchema.safeParse('custom:x y').success).toBe(false);
    expect(fontComboSchema.safeParse('irgendwas').success).toBe(false);
  });
});

describe('preferences and tenant settings schemas', () => {
  it('accepts an empty object (every key optional)', () => {
    expect(preferencesSchema.safeParse({}).success).toBe(true);
    expect(tenantSettingsSchema.safeParse({}).success).toBe(true);
  });

  it('rejects an invalid theme id', () => {
    const result = preferencesSchema.safeParse({ theme: 'geisterhand' });
    expect(result.success).toBe(false);
  });

  it('rejects non-boolean followSystem', () => {
    expect(tenantSettingsSchema.safeParse({ defaultFollowSystem: 'ja' }).success).toBe(false);
  });
});

describe('parseStoredJson', () => {
  it('parses a well-formed blob', () => {
    const parsed = parseStoredJson(preferencesSchema, '{"theme":"fjord","followSystem":false}');
    expect(parsed).toEqual({ theme: 'fjord', followSystem: false });
  });

  it('falls back to the schema default on null, corrupt or invalid content', () => {
    expect(parseStoredJson(preferencesSchema, null)).toEqual({});
    expect(parseStoredJson(preferencesSchema, 'not json')).toEqual({});
    expect(parseStoredJson(preferencesSchema, '{"theme":"neon"}')).toEqual({});
    expect(parseStoredJson(preferencesSchema, '[1,2]')).toEqual({});
  });
});

describe('mergeDefined', () => {
  it('keeps stored keys that the patch leaves out and overwrites given ones', () => {
    const stored = { theme: 'fjord' as const, followSystem: false };
    const merged = mergeDefined(stored, { followSystem: true, lightTheme: undefined });
    expect(merged).toEqual({ theme: 'fjord', followSystem: true });
  });
});

describe('resolveEffectivePreferences', () => {
  it('returns the built-in defaults when both layers are empty', () => {
    expect(resolveEffectivePreferences({}, {})).toEqual(BUILT_IN_PREFERENCES);
    expect(BUILT_IN_PREFERENCES).toEqual({
      theme: 'monikihell',
      followSystem: true,
      lightTheme: 'monikihell',
      darkTheme: 'moniki',
      fontCombo: 'moniki',
    });
  });

  it('prefers tenant defaults over the built-ins per key', () => {
    const effective = resolveEffectivePreferences(
      {},
      { defaultTheme: 'kupfer', defaultFollowSystem: false, defaultFontCombo: 'buch' },
    );
    expect(effective.theme).toBe('kupfer');
    expect(effective.followSystem).toBe(false);
    expect(effective.fontCombo).toBe('buch');
    // Untouched keys keep falling through to the built-in defaults.
    expect(effective.lightTheme).toBe('monikihell');
    expect(effective.darkTheme).toBe('moniki');
  });

  it('prefers the user value over the tenant default per key', () => {
    const effective = resolveEffectivePreferences(
      { theme: 'salbei', followSystem: true },
      { defaultTheme: 'kupfer', defaultFollowSystem: false, defaultLightTheme: 'sand' },
    );
    expect(effective.theme).toBe('salbei');
    expect(effective.followSystem).toBe(true);
    expect(effective.lightTheme).toBe('sand');
  });
});
