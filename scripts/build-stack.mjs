#!/usr/bin/env node
/**
 * Stack manifest for Settings > About (card F5, docs/spec/01 "About").
 *
 * The component list is fixed — it mirrors the approved screen
 * docs/spec/design/screens/About.dc.html exactly (npm package, display name,
 * i18n key of the purpose line). Version and license are never typed by hand:
 * both are read from package-lock.json at build time.
 *
 * Build tools (TypeScript, Vite) do not exist in the runtime image, so the
 * manifest must be generated during the build stage; the runtime only reads
 * the JSON (src/server/stack-manifest.ts). The server-side loader runs this
 * script with --stdout instead when no build output exists (dev, tests).
 *
 * Usage: node scripts/build-stack.mjs [--root <dir>] [--lock <file>]
 *                                    [--out <file>] [--stdout]
 * Fails with a clear message naming every listed package the lockfile lacks.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Component groups in screen order; components in table order. */
export const STACK_COMPONENTS = [
  {
    id: 'server',
    components: [
      {
        package: 'fastify',
        name: 'Fastify',
        purposeKey: 'settings:aboutStackPurposeHttpApi',
      },
      {
        package: 'kysely',
        name: 'Kysely',
        purposeKey: 'settings:aboutStackPurposeDatabaseAccess',
      },
      {
        package: 'pg',
        name: 'pg',
        purposeKey: 'settings:aboutStackPurposePgDriver',
      },
      {
        package: '@hocuspocus/server',
        name: 'Hocuspocus',
        purposeKey: 'settings:aboutStackPurposeLiveCollaboration',
      },
      {
        package: '@modelcontextprotocol/sdk',
        name: 'MCP SDK',
        purposeKey: 'settings:aboutStackPurposeAiAccess',
      },
    ],
  },
  {
    id: 'web',
    components: [
      {
        package: 'react',
        name: 'React',
        purposeKey: 'settings:aboutStackPurposeUserInterface',
      },
      {
        package: 'react-router',
        name: 'React Router',
        purposeKey: 'settings:aboutStackPurposeNavigation',
      },
      {
        package: '@tanstack/react-query',
        name: 'TanStack Query',
        purposeKey: 'settings:aboutStackPurposeDataLoading',
      },
      {
        package: '@dnd-kit/core',
        name: 'dnd kit',
        purposeKey: 'settings:aboutStackPurposeDragDrop',
      },
      {
        package: 'i18next',
        name: 'i18next',
        purposeKey: 'settings:aboutStackPurposeTranslations',
      },
    ],
  },
  {
    id: 'editor',
    components: [
      {
        package: '@tiptap/react',
        name: 'TipTap',
        purposeKey: 'settings:aboutStackPurposeTextEditor',
      },
      {
        // The screen names the document model "ProseMirror"; the shipped
        // representative of that project family is prosemirror-model.
        package: 'prosemirror-model',
        name: 'ProseMirror',
        purposeKey: 'settings:aboutStackPurposeDocumentModel',
      },
      {
        package: 'yjs',
        name: 'Yjs',
        purposeKey: 'settings:aboutStackPurposeSimultaneousEditing',
      },
      {
        package: 'mermaid',
        name: 'Mermaid',
        purposeKey: 'settings:aboutStackPurposeDiagramsUml',
      },
      {
        package: 'bpmn-js',
        name: 'bpmn-js',
        purposeKey: 'settings:aboutStackPurposeBpmnDiagrams',
        // The lockfile license field only points to the license file
        // ("SEE LICENSE IN LICENSE"); the label shown is the bpmn.io license.
        license: 'bpmn.io',
      },
    ],
  },
  {
    id: 'build',
    components: [
      {
        package: 'typescript',
        name: 'TypeScript',
        purposeKey: 'settings:aboutStackPurposeLanguage',
      },
      {
        package: 'vite',
        name: 'Vite',
        purposeKey: 'settings:aboutStackPurposeBundler',
      },
    ],
  },
];

function flag(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

/** Resolves one component against the lockfile packages map. */
function resolveComponent(entry, lock) {
  const key = `node_modules/${entry.package}`;
  const found = lock.packages?.[key];
  if (found === undefined || typeof found.version !== 'string') {
    return {
      error: `${entry.package} (group "${entry.id}") is listed in the stack manifest but missing from package-lock.json`,
    };
  }
  const license =
    typeof entry.license === 'string'
      ? entry.license
      : typeof found.license === 'string'
        ? found.license
        : null;
  return {
    value: {
      package: entry.package,
      name: entry.name,
      purposeKey: entry.purposeKey,
      version: found.version,
      license,
    },
  };
}

/** Builds the manifest object; throws with all missing packages at once. */
export function buildStackManifest(lock) {
  const problems = [];
  const groups = STACK_COMPONENTS.map((group) => ({
    id: group.id,
    components: group.components
      .map((entry) => {
        const resolved = resolveComponent({ ...entry, id: group.id }, lock);
        if (resolved.error !== undefined) {
          problems.push(resolved.error);
          return undefined;
        }
        return resolved.value;
      })
      .filter((component) => component !== undefined),
  }));
  if (problems.length > 0) {
    throw new Error(
      `stack manifest build failed:\n${problems.map((p) => `  - ${p}`).join('\n')}\n` +
        'Add the package to package.json or remove it from STACK_COMPONENTS in scripts/build-stack.mjs.',
    );
  }
  return { groups };
}

function main() {
  const root = resolve(flag('root') ?? dirname(dirname(fileURLToPath(import.meta.url))));
  const lockPath = resolve(flag('lock') ?? join(root, 'package-lock.json'));
  const outPath = resolve(flag('out') ?? join(root, 'dist', 'server', 'stack-manifest.json'));

  let lock;
  try {
    lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch (err) {
    console.error(`stack manifest build failed: cannot read lockfile ${lockPath}: ${err.message}`);
    process.exit(1);
  }

  let manifest;
  try {
    manifest = buildStackManifest(lock);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  if (process.argv.includes('--stdout')) {
    process.stdout.write(json);
    return;
  }
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, json);
  const count = manifest.groups.reduce((sum, g) => sum + g.components.length, 0);
  console.log(`stack manifest: ${count} components -> ${outPath}`);
}

if (process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`) {
  main();
}
