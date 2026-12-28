import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// Card F5: the stack manifest for Settings > About. Runs the real script
// over the real package-lock.json into a temporary file.

interface ManifestComponent {
  package: string;
  name: string;
  purposeKey: string;
  version: string;
  license: string | null;
}
interface Manifest {
  groups: { id: string; components: ManifestComponent[] }[];
}

const workDir = mkdtempSync(join(tmpdir(), 'moniki-stack-'));

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function runScript(args: string[]) {
  return spawnSync(process.execPath, ['scripts/build-stack.mjs', ...args], {
    encoding: 'utf8',
  });
}

const lock = JSON.parse(
  readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'),
) as { packages: Record<string, { version?: string; license?: string | false }> };

/** The screen's tables verbatim: group ids and (package, display name). */
const SCREEN = {
  server: [
    ['fastify', 'Fastify'],
    ['kysely', 'Kysely'],
    ['pg', 'pg'],
    ['@hocuspocus/server', 'Hocuspocus'],
    ['@modelcontextprotocol/sdk', 'MCP SDK'],
  ],
  web: [
    ['react', 'React'],
    ['react-router', 'React Router'],
    ['@tanstack/react-query', 'TanStack Query'],
    ['@dnd-kit/core', 'dnd kit'],
    ['i18next', 'i18next'],
  ],
  editor: [
    ['@tiptap/react', 'TipTap'],
    ['prosemirror-model', 'ProseMirror'],
    ['yjs', 'Yjs'],
    ['mermaid', 'Mermaid'],
    ['bpmn-js', 'bpmn-js'],
  ],
  build: [
    ['typescript', 'TypeScript'],
    ['vite', 'Vite'],
  ],
} as const;

describe('build-stack', () => {
  it('writes a manifest whose version and license equal the lockfile for every component', () => {
    const outFile = join(workDir, 'stack-manifest.json');
    runScript(['--out', outFile]);
    const manifest = JSON.parse(readFileSync(outFile, 'utf8')) as Manifest;

    // Group order and members mirror About.dc.html exactly.
    expect(manifest.groups.map((g) => g.id)).toEqual(['server', 'web', 'editor', 'build']);
    for (const [groupId, rows] of Object.entries(SCREEN)) {
      const group = manifest.groups.find((g) => g.id === groupId);
      expect(group?.components.map((c) => [c.package, c.name])).toEqual(
        rows.map(([pkg, name]) => [pkg, name]),
      );
      for (const component of group?.components ?? []) {
        const entry = lock.packages[`node_modules/${component.package}`];
        expect(entry?.version, component.package).toBeTypeOf('string');
        expect(component.version, component.package).toBe(entry?.version);
        if (component.package === 'bpmn-js') {
          // Its lockfile license field only points to a file.
          expect(component.license).toBe('bpmn.io');
        } else {
          expect(component.license, component.package).toBe(entry?.license ?? null);
        }
        expect(component.purposeKey, component.package).toMatch(/^settings:aboutStackPurpose/);
      }
    }
    expect(manifest.groups.reduce((n, g) => n + g.components.length, 0)).toBe(17);
  });

  it('answers the same JSON on stdout', () => {
    const outFile = join(workDir, 'stack-stdout.json');
    runScript(['--out', outFile]);
    const stdout = runScript(['--stdout']);
    expect(stdout.status).toBe(0);
    expect(stdout.stdout).toBe(readFileSync(outFile, 'utf8'));
  });

  it('fails with a clear message naming every package the lockfile lacks', () => {
    const brokenLock = { ...lock, packages: { ...lock.packages } };
    delete brokenLock.packages['node_modules/mermaid'];
    delete brokenLock.packages['node_modules/react-router'];
    const lockFile = join(workDir, 'broken-lock.json');
    const outFile = join(workDir, 'broken-manifest.json');
    writeFileSync(lockFile, JSON.stringify(brokenLock));

    const run = runScript(['--lock', lockFile, '--out', outFile]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('mermaid');
    expect(run.stderr).toContain('react-router');
    expect(run.stderr).toContain('missing from package-lock.json');
  });
});
