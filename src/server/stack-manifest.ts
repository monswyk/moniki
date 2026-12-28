import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Stack manifest for Settings > About (card F5, docs/spec/01 "About").
 * scripts/build-stack.mjs generates the JSON at build time into
 * dist/server/stack-manifest.json; the production image carries only dist/,
 * so that file is the single source at runtime. In dev and tests there is no
 * build output — then the same script is invoked with --stdout and its JSON
 * is parsed on demand (docs/spec/01: versions are collected at build time,
 * never typed by hand).
 *
 * The purposeKey values are translated by the About page (card F6); the
 * declaration below keeps `npm run check-i18n` aware of the dynamic keys.
 */

// i18n-keys: settings:aboutStackPurposeHttpApi settings:aboutStackPurposeDatabaseAccess settings:aboutStackPurposePgDriver settings:aboutStackPurposeLiveCollaboration settings:aboutStackPurposeAiAccess settings:aboutStackPurposeUserInterface settings:aboutStackPurposeNavigation settings:aboutStackPurposeDataLoading settings:aboutStackPurposeDragDrop settings:aboutStackPurposeTranslations settings:aboutStackPurposeTextEditor settings:aboutStackPurposeDocumentModel settings:aboutStackPurposeSimultaneousEditing settings:aboutStackPurposeDiagramsUml settings:aboutStackPurposeBpmnDiagrams settings:aboutStackPurposeLanguage settings:aboutStackPurposeBundler

/** One row of a stack table on the About screen. */
export interface StackComponent {
  /** npm package name the version and license were read from. */
  package: string;
  /** Display name exactly as in About.dc.html. */
  name: string;
  /** i18n key of the purpose line (settings namespace). */
  purposeKey: string;
  version: string;
  /** SPDX id, the bpmn.io label, or null when the lockfile names no license. */
  license: string | null;
}

export interface StackGroup {
  /** Group id (server|web|editor|build); the UI maps it to a section title. */
  id: string;
  components: readonly StackComponent[];
}

/**
 * Walks up from the module directory until the moniki package.json appears —
 * the same trick version.ts uses, so it works in src/ (tsx, vitest) and in
 * the compiled layout dist/server/server/.
 */
function findPackageRoot(startDir: string): string {
  let dir = startDir;
  for (;;) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) {
      const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: string };
      if (pkg.name === 'moniki') {
        return dir;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error('package.json with name "moniki" not found in any parent directory');
    }
    dir = parent;
  }
}

/** Parses and shape-checks one manifest JSON document. */
function parseManifest(json: string): readonly StackGroup[] {
  const parsed = JSON.parse(json) as { groups?: unknown };
  if (!Array.isArray(parsed.groups)) {
    throw new Error('stack manifest is missing its "groups" array');
  }
  const groups = parsed.groups.map((raw) => {
    const group = raw as { id?: unknown; components?: unknown };
    if (typeof group.id !== 'string' || !Array.isArray(group.components)) {
      throw new Error('stack manifest group needs an "id" and a "components" array');
    }
    const components = group.components.map((rawComponent) => {
      const c = rawComponent as Partial<StackComponent>;
      if (
        typeof c.package !== 'string' ||
        typeof c.name !== 'string' ||
        typeof c.purposeKey !== 'string' ||
        typeof c.version !== 'string'
      ) {
        throw new Error(`stack manifest component of group "${group.id}" is malformed`);
      }
      return {
        package: c.package,
        name: c.name,
        purposeKey: c.purposeKey,
        version: c.version,
        license: typeof c.license === 'string' ? c.license : null,
      } satisfies StackComponent;
    });
    return { id: group.id, components } satisfies StackGroup;
  });
  return groups;
}

/** Reads the build output; generates on demand from the lockfile when absent. */
export function loadStackManifest(rootDir?: string): readonly StackGroup[] {
  const root = rootDir ?? findPackageRoot(dirname(fileURLToPath(import.meta.url)));
  const built = join(root, 'dist', 'server', 'stack-manifest.json');
  if (existsSync(built)) {
    return parseManifest(readFileSync(built, 'utf8'));
  }
  const script = join(root, 'scripts', 'build-stack.mjs');
  const run = spawnSync(process.execPath, [script, '--root', root, '--stdout'], {
    encoding: 'utf8',
  });
  if (run.status !== 0) {
    throw new Error(
      `stack manifest generation failed (exit ${String(run.status)}): ${run.stderr.trim() || run.error?.message || 'unknown error'}`,
    );
  }
  return parseManifest(run.stdout);
}

let cached: readonly StackGroup[] | null = null;

/** The stack groups for system.about; the result is read once per process. */
export function stackGroups(): readonly StackGroup[] {
  cached ??= loadStackManifest();
  return cached;
}

/** Test hook: forces the next stackGroups() call to re-read/re-generate. */
export function resetStackGroupsCache(): void {
  cached = null;
}
