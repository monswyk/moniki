import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import {
  deleteInstanceSetting,
  readInstanceSetting,
  UI_LANGUAGE_SETTING_KEY,
  writeInstanceSetting,
} from '../../db/repositories/instance-settings.js';
import type { Database } from '../../db/schema.js';
import { packageRoot } from '../../i18n.js';
import { defineService } from '../define.js';
import { ValidationError } from '../errors.js';

/**
 * Language services (card E1, docs/spec/07): the settings page lists the
 * built-in English plus every language add-on found on disk, an instance
 * admin picks the instance default UI language, and the login page fetches
 * the translation resources of the enabled add-on languages without being
 * signed in.
 *
 * Packs live in two places: bundled under `<packageRoot>/addons/lang-<code>/`
 * and installed under `<dataDir>/addons/<code>/`; an installed pack with the
 * same code overrides the bundled one. A pack is enabled when its code is in
 * the runtime list from MONIKI_LANGUAGES (`ctx.runtime.enabledLanguages`) or
 * an `addons` table row with that code is enabled.
 */

/** The built-in core language; it is never an add-on pack. */
const BUILT_IN_CODE = 'en';
const BUILT_IN_NAME = 'English';

/** App version of the built-in entry, from the package.json at packageRoot. */
function readAppVersion(): string {
  const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
    version?: unknown;
  };
  return typeof pkg.version === 'string' ? pkg.version : '';
}
const appVersion = readAppVersion();

/** Language pack manifest layout, e.g.
 * `{"type":"language","code":"de","name":"Deutsch","version":"1.0.0","moniki":">=0.1.0"}`. */
const manifestSchema = z.looseObject({
  type: z.literal('language'),
  code: z.string().regex(/^[a-z]{2}$/, 'code must be a two-letter language code'),
  name: z.string().min(1).max(100),
  version: z.string().min(1).max(50),
  moniki: z.string().min(1).optional(),
});

/** One language pack discovered on disk. */
interface LanguagePack {
  code: string;
  name: string;
  version: string;
  /** Directory holding the manifest and its `locales/` files. */
  dir: string;
}

function listDirectories(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

/** Reads and validates one pack directory; invalid or unreadable manifests
 * are logged and skipped so one broken pack never takes the list down. */
function readPack(dir: string, logger: FastifyBaseLogger): LanguagePack | null {
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    return null;
  }
  try {
    const parsed = manifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    if (!parsed.success) {
      logger.warn({ manifestPath }, 'skipping language pack with an invalid manifest');
      return null;
    }
    return { code: parsed.data.code, name: parsed.data.name, version: parsed.data.version, dir };
  } catch {
    logger.warn({ manifestPath }, 'skipping language pack with an unparseable manifest');
    return null;
  }
}

/** Bundled directory of one language code, used for both manifests and the
 * locale resources of a pack. */
function bundledPackDir(code: string): string {
  return join(packageRoot, 'addons', `lang-${code}`);
}

/** Installed directory of one language code. */
function installedPackDir(dataDir: string, code: string): string {
  return join(dataDir, 'addons', code);
}

/** All packs on disk keyed by code; installed entries override bundled ones
 * with the same code. Packs claiming the built-in code are ignored. */
function discoverPacks(dataDir: string, logger: FastifyBaseLogger): Map<string, LanguagePack> {
  const packs = new Map<string, LanguagePack>();
  const accept = (pack: LanguagePack | null): void => {
    if (pack !== null && pack.code !== BUILT_IN_CODE) {
      packs.set(pack.code, pack);
    }
  };
  for (const entry of listDirectories(join(packageRoot, 'addons')).sort()) {
    if (/^lang-[a-z]{2}$/.test(entry)) {
      accept(readPack(join(packageRoot, 'addons', entry), logger));
    }
  }
  for (const entry of listDirectories(join(dataDir, 'addons')).sort()) {
    accept(readPack(join(dataDir, 'addons', entry), logger));
  }
  return packs;
}

/** Codes whose packs count as enabled: the runtime MONIKI_LANGUAGES list
 * plus enabled `addons` table rows. The table is instance-wide
 * (docs/spec/02), so no `scoped()` filter applies to it. */
async function enabledCodes(ctx: {
  db: Kysely<Database>;
  runtime: { enabledLanguages: readonly string[] };
}): Promise<Set<string>> {
  const rows = await ctx.db
    .selectFrom('addons')
    .select('code')
    .where('type', '=', 'language')
    .where('enabled', '=', true)
    .execute();
  return new Set([...ctx.runtime.enabledLanguages, ...rows.map((row) => row.code)]);
}

/** Instance default UI language (settings storage, card E1). */
export async function readInstanceUiLanguage(db: Kysely<Database>): Promise<string | null> {
  return readInstanceSetting(db, UI_LANGUAGE_SETTING_KEY);
}

const languageEntrySchema = z.object({
  code: z.string(),
  name: z.string(),
  version: z.string(),
  status: z.enum(['built-in', 'enabled', 'disabled']),
  builtIn: z.boolean(),
});

export const languageListService = defineService({
  name: 'languages.list',
  description: 'Lists the built-in language and every installed language pack with its status.',
  input: z.object({}),
  output: z.object({
    defaultLanguage: z.string().nullable(),
    languages: z.array(languageEntrySchema),
  }),
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/languages' },
  mcp: { tool: 'list_languages' },
  handler: async (ctx) => {
    const packs = discoverPacks(ctx.runtime.dataDir, ctx.logger);
    const enabled = await enabledCodes(ctx);
    const languages: z.infer<typeof languageEntrySchema>[] = [
      {
        code: BUILT_IN_CODE,
        name: BUILT_IN_NAME,
        version: appVersion,
        status: 'built-in',
        builtIn: true,
      },
    ];
    for (const pack of [...packs.values()].sort((a, b) => a.code.localeCompare(b.code))) {
      languages.push({
        code: pack.code,
        name: pack.name,
        version: pack.version,
        status: enabled.has(pack.code) ? 'enabled' : 'disabled',
        builtIn: false,
      });
    }
    return {
      defaultLanguage: await readInstanceUiLanguage(ctx.db),
      languages,
    };
  },
});

export const languageSetDefaultService = defineService({
  name: 'languages.setDefault',
  description:
    'Sets the instance default UI language; null clears it back to the browser language order.',
  input: z.object({ code: z.string().min(2).max(10).nullable() }),
  output: z.object({ defaultLanguage: z.string().nullable() }),
  permission: { action: 'instanceAdmin' },
  http: { method: 'PUT', path: '/api/languages/default' },
  mcp: { tool: 'set_default_language' },
  handler: async (ctx, { code }) => {
    if (code === null) {
      await deleteInstanceSetting(ctx.db, UI_LANGUAGE_SETTING_KEY);
      return { defaultLanguage: null };
    }
    // Only the built-in code or a pack actually present on disk can become
    // the instance default; anything else is a wrong payload field.
    if (code !== BUILT_IN_CODE && !discoverPacks(ctx.runtime.dataDir, ctx.logger).has(code)) {
      throw new ValidationError([
        { path: 'code', message: 'Unknown language: only installed packs can be the default' },
      ]);
    }
    await writeInstanceSetting(ctx.db, UI_LANGUAGE_SETTING_KEY, code);
    return { defaultLanguage: code };
  },
});

/** Namespace names available in the core locale; only these namespaces are
 * ever served, so a stray file inside a pack cannot invent one. */
function coreNamespaceNames(): Set<string> {
  return new Set(
    listDirectoryFiles(join(packageRoot, 'locales', BUILT_IN_CODE))
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length)),
  );
}

function listDirectoryFiles(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
}

/** Parses every `<langDir>/locales/*.json` of one directory into `target`,
 * overriding same-name namespaces already present; unknown namespaces and
 * unparseable files are skipped (with a log line). */
function loadLocaleDir(
  target: Record<string, unknown>,
  langDir: string,
  knownNamespaces: Set<string>,
  logger: FastifyBaseLogger,
): void {
  for (const fileName of listDirectoryFiles(join(langDir, 'locales')).sort()) {
    if (!fileName.endsWith('.json')) {
      continue;
    }
    const namespace = fileName.slice(0, -'.json'.length);
    if (!knownNamespaces.has(namespace)) {
      continue;
    }
    const filePath = join(langDir, 'locales', fileName);
    try {
      target[namespace] = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    } catch {
      logger.warn({ filePath }, 'skipping unparseable locale file');
    }
  }
}

export const languageLocalesService = defineService({
  name: 'languages.locales',
  description:
    'Serves the translation resources of the enabled add-on languages for the login page and UI.',
  input: z.object({}),
  output: z.object({
    resources: z.record(z.string(), z.record(z.string(), z.unknown())),
  }),
  // Public on purpose: the login page needs the translations before anyone
  // has a session (docs/spec/07).
  permission: { action: 'public' },
  http: { method: 'GET', path: '/api/locales' },
  mcp: { tool: 'get_locale_resources' },
  handler: async (ctx) => {
    const packs = discoverPacks(ctx.runtime.dataDir, ctx.logger);
    const enabled = await enabledCodes(ctx);
    const knownNamespaces = coreNamespaceNames();
    const resources: Record<string, Record<string, unknown>> = {};
    for (const code of [...packs.keys()].sort()) {
      if (!enabled.has(code)) {
        continue;
      }
      const namespaces: Record<string, unknown> = {};
      // Installed files override bundled files per namespace file.
      loadLocaleDir(namespaces, bundledPackDir(code), knownNamespaces, ctx.logger);
      loadLocaleDir(
        namespaces,
        installedPackDir(ctx.runtime.dataDir, code),
        knownNamespaces,
        ctx.logger,
      );
      resources[code] = namespaces;
    }
    return { resources };
  },
});

/** Language services registered with every instance. */
export const languageServices = [
  languageListService,
  languageSetDefaultService,
  languageLocalesService,
];
