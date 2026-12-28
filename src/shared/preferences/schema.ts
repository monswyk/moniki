/**
 * Shared preference schemas (card U3, docs/spec/design/README.md §Themes and
 * §Font combinations). The server services and the web app validate with
 * exactly these schemas (`src/shared` is compiled into both builds), and
 * `resolveEffectivePreferences` is the single fallback chain: user value →
 * tenant default → built-in default.
 */
import { z } from 'zod';

/** The eight approved theme ids, dark first (README §Themes). */
export const THEME_IDS = [
  'moniki',
  'fjord',
  'mitternacht',
  'kupfer',
  'monikihell',
  'salbei',
  'sand',
  'lavendel',
] as const;

export type ThemeId = (typeof THEME_IDS)[number];

export const themeIdSchema = z.enum(THEME_IDS);

/** The ten approved font combination ids (README §Font combinations). */
export const FONT_COMBO_IDS = [
  'moniki',
  'klassisch',
  'editorial',
  'source',
  'buch',
  'zeitung',
  'kraeftig',
  'plakativ',
  'feierlich',
  'technisch',
] as const;

export type FontComboId = (typeof FONT_COMBO_IDS)[number];

/** `custom:<id>` refers to a custom combination; U11 validates it for real.
 * Here only the shape is checked so a malformed id never reaches storage. */
const CUSTOM_FONT_PATTERN = /^custom:[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const fontComboSchema = z
  .string()
  .refine(
    (value) =>
      (FONT_COMBO_IDS as readonly string[]).includes(value) || CUSTOM_FONT_PATTERN.test(value),
    { message: 'Unknown font combination id (use one of the approved ids or custom:<id>)' },
  );

/** Everything a user may personalise; every key optional means "no own
 * choice yet" and falls through to the tenant default. */
export const preferencesSchema = z.object({
  theme: themeIdSchema.optional(),
  followSystem: z.boolean().optional(),
  lightTheme: themeIdSchema.optional(),
  darkTheme: themeIdSchema.optional(),
  fontCombo: fontComboSchema.optional(),
});

export type Preferences = z.infer<typeof preferencesSchema>;

/** Input of the update services (card E2): every key may additionally be
 * sent as `null`, which DELETES the stored key — the value then falls
 * through to the next layer again (the "use the default" buttons of the
 * account page need exactly this). Absent keys keep their value as before. */
export const preferencesPatchSchema = preferencesSchema.extend({
  theme: themeIdSchema.nullable().optional(),
  followSystem: z.boolean().nullable().optional(),
  lightTheme: themeIdSchema.nullable().optional(),
  darkTheme: themeIdSchema.nullable().optional(),
  fontCombo: fontComboSchema.nullable().optional(),
});

export type PreferencesPatch = z.infer<typeof preferencesPatchSchema>;

/** Tenant-level defaults set by tenant admins; same fall-through semantics. */
export const tenantSettingsSchema = z.object({
  defaultTheme: themeIdSchema.optional(),
  defaultFollowSystem: z.boolean().optional(),
  defaultLightTheme: themeIdSchema.optional(),
  defaultDarkTheme: themeIdSchema.optional(),
  defaultFontCombo: fontComboSchema.optional(),
  /** Spec 06 "can be disabled per tenant" (card D3): false makes `/mcp`
   * answer 403 for tokens of this tenant. Stored settings written before
   * this key exist simply miss it, so the reading side treats an absent
   * key as enabled — `mcpEnabledFor` encodes that default-on rule. */
  mcpEnabled: z.boolean().optional(),
  /** Spec 13 §1 (card V3): the vault area is optional per tenant; the
   * default is OFF, unlike mcpEnabled — only an explicit `true` enables. */
  vaultsEnabled: z.boolean().optional(),
});

export type TenantSettings = z.infer<typeof tenantSettingsSchema>;

/** The MCP tenant switch with its default-on rule (card D3, spec 06): only
 * an explicit `false` disables; absent or corrupt stored settings enable. */
export function mcpEnabledFor(settings: TenantSettings): boolean {
  return settings.mcpEnabled !== false;
}

/** The vaults tenant switch with its default-off rule (card V3, spec 13 §1):
 * only an explicit `true` enables; absent or corrupt stored settings disable. */
export function vaultsEnabledFor(settings: TenantSettings): boolean {
  return settings.vaultsEnabled === true;
}

/** Fully resolved values: no key can be missing downstream. */
export const effectivePreferencesSchema = z.object({
  theme: themeIdSchema,
  followSystem: z.boolean(),
  lightTheme: themeIdSchema,
  darkTheme: themeIdSchema,
  fontCombo: fontComboSchema,
});

export type EffectivePreferences = z.infer<typeof effectivePreferencesSchema>;

/** Built-in defaults (README §Themes: default light `monikihell`, default
 * dark `moniki`, follow system on; §Font combinations: default `moniki`). */
export const BUILT_IN_PREFERENCES: EffectivePreferences = {
  theme: 'monikihell',
  followSystem: true,
  lightTheme: 'monikihell',
  darkTheme: 'moniki',
  fontCombo: 'moniki',
};

/** The fallback chain: user value, else tenant default, else built-in. */
export function resolveEffectivePreferences(
  user: Preferences,
  tenant: TenantSettings,
): EffectivePreferences {
  return {
    theme: user.theme ?? tenant.defaultTheme ?? BUILT_IN_PREFERENCES.theme,
    followSystem:
      user.followSystem ?? tenant.defaultFollowSystem ?? BUILT_IN_PREFERENCES.followSystem,
    lightTheme: user.lightTheme ?? tenant.defaultLightTheme ?? BUILT_IN_PREFERENCES.lightTheme,
    darkTheme: user.darkTheme ?? tenant.defaultDarkTheme ?? BUILT_IN_PREFERENCES.darkTheme,
    fontCombo: user.fontCombo ?? tenant.defaultFontCombo ?? BUILT_IN_PREFERENCES.fontCombo,
  };
}

/** Parses a stored JSON text column back into `schema`, tolerating corrupt
 * content (never a throw path for reads): anything invalid becomes `{}`. */
export function parseStoredJson<T extends z.ZodType>(schema: T, stored: string | null): z.infer<T> {
  if (stored === null) {
    return schema.parse({});
  }
  try {
    const parsed: unknown = JSON.parse(stored);
    const result = schema.safeParse(parsed);
    return result.success ? result.data : schema.parse({});
  } catch {
    return schema.parse({});
  }
}

/** Merges a validated partial patch over the stored object. `undefined`
 * means "keep" (absent), `null` deletes the key so the value falls through
 * to the next layer again (card E2 closes the U3 "no delete" open point). */
export function mergeDefined<S extends Record<string, unknown>, P extends Record<string, unknown>>(
  stored: S,
  patch: P,
): S & P {
  const next: Record<string, unknown> = { ...stored };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete next[key];
    } else if (value !== undefined) {
      next[key] = value;
    }
  }
  return next as S & P;
}
