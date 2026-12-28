import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { unzipSync } from 'fflate';
import { buildApp } from '../../src/server/app.js';
import { loadConfig } from '../../src/server/config.js';
import { extensionFiles, packExtension } from '../../scripts/build-mcpb.mjs';
import { testEnv } from './services/helpers.js';

interface PackageJson {
  version: string;
}

interface Manifest {
  manifest_version: string;
  name: string;
  display_name: string;
  version: string;
  description: string;
  author: { name: string };
  icon: string;
  license: string;
  server: {
    type: string;
    entry_point: string;
    mcp_config: { command: string; args: string[]; env: Record<string, string> };
  };
  user_config: Record<
    string,
    { type: string; title: string; description: string; required: boolean; sensitive?: boolean }
  >;
}

/** Internal infrastructure names must never ship inside the extension (rule i). */
const FORBIDDEN_IN_PACKAGE = [
  'whizzkid',
  'hanseat',
  'moniki-dev',
  '192.168.',
  '10.0.',
  'localhost',
];

const pkgVersion = (
  JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as PackageJson
).version;

const workDir = mkdtempSync(join(tmpdir(), 'moniki-mcpb-'));
const bridgeSource = extensionFiles()['server/index.js']!.toString('utf8');

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('moniki.mcpb package (card F8)', () => {
  it('contains exactly the expected files', () => {
    const outFile = join(workDir, 'web/downloads/moniki.mcpb');
    packExtension(outFile);
    const names = Object.keys(unzipSync(readFileSync(outFile))).sort();
    expect(names).toEqual(['icon.png', 'manifest.json', 'server/index.js']);
  });

  it('repeated packing is byte-identical', () => {
    const a = join(workDir, 'a.mcpb');
    const b = join(workDir, 'b.mcpb');
    packExtension(a);
    packExtension(b);
    expect(readFileSync(a).equals(readFileSync(b))).toBe(true);
  });

  it('manifest follows the MCPB 0.3 schema and carries the package version', () => {
    const manifest = JSON.parse(
      extensionFiles()['manifest.json']!.toString('utf8'),
    ) as unknown as Manifest;
    expect(manifest.manifest_version).toBe('0.3');
    expect(manifest.name).toBe('moniki');
    expect(manifest.version).toBe(pkgVersion);
    expect(manifest.description.length).toBeGreaterThan(20);
    expect(manifest.author.name).toBe('Monswyk AG');
    expect(manifest.license).toBe('AGPL-3.0-only');
    expect(manifest.icon).toBe('icon.png');
    expect(manifest.server.type).toBe('node');
    expect(manifest.server.entry_point).toBe('server/index.js');
    expect(manifest.server.mcp_config.command).toBe('node');
    expect(manifest.server.mcp_config.args).toEqual(['${__dirname}/server/index.js']);
    expect(manifest.server.mcp_config.env).toEqual({
      MONIKI_ADDRESS: '${user_config.address}',
      MONIKI_TOKEN: '${user_config.token}',
      MONIKI_CA_CERT: '${user_config.ca_cert}',
    });
  });

  it('user_config asks for address, sensitive token and optional CA file only', () => {
    const manifest = JSON.parse(
      extensionFiles()['manifest.json']!.toString('utf8'),
    ) as unknown as Manifest;
    const keys = Object.keys(manifest.user_config).sort();
    expect(keys).toEqual(['address', 'ca_cert', 'token']);
    expect(manifest.user_config.address!.required).toBe(true);
    expect(manifest.user_config.address!.type).toBe('string');
    expect(manifest.user_config.token!.required).toBe(true);
    expect(manifest.user_config.token!.sensitive).toBe(true);
    expect(manifest.user_config.ca_cert!.required).toBe(false);
    expect(manifest.user_config.ca_cert!.type).toBe('file');
    // No "switch certificate checking off" anywhere.
    const raw = JSON.stringify(manifest).toLowerCase();
    expect(raw).not.toContain('insecure');
    expect(raw).not.toContain('disable certificate');
    expect(raw).not.toContain('rejectunauthorized');
  });

  it('carries no secrets and no internal host names', () => {
    const files = extensionFiles();
    const haystack = [
      files['manifest.json']!.toString('utf8'),
      bridgeSource,
      // The icon is binary but committed brand material; names are what matter.
      ...Object.keys(files),
    ]
      .join('\n')
      .toLowerCase();
    for (const needle of FORBIDDEN_IN_PACKAGE) {
      expect(haystack, `package contains ${needle}`).not.toContain(needle);
    }
    expect(haystack).not.toMatch(/mk_[a-z0-9]/);
    expect(haystack).not.toContain('bearer mk_');
  });

  it('serves the download under the exact file name with a disposition', async () => {
    const webRoot = join(workDir, 'web');
    mkdirSync(join(webRoot, 'downloads'), { recursive: true });
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>fixture</title>');
    packExtension(join(webRoot, 'downloads/moniki.mcpb'));
    const app = buildApp(loadConfig(testEnv()), { migrate: false, webDist: webRoot });
    const response = await app.inject({ method: 'GET', url: '/downloads/moniki.mcpb' });
    await app.close();
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-disposition']).toBe('attachment; filename="moniki.mcpb"');
    expect(response.body.length).toBeGreaterThan(1000);
  });
});

describe('bridge bundling', () => {
  it('is one self-contained CommonJS file without node_modules', () => {
    // The bundle embeds zod (SDK schemas) but must not reference externals.
    expect(bridgeSource).toContain('moniki-bridge');
    const externals = [...bridgeSource.matchAll(/require\("([^"]+)"\)/g)]
      .map((m) => m[1]!)
      .filter((id) => !id.startsWith('node:'));
    expect(externals).toEqual([]);
  });

  it('refuses a missing configuration on stderr before the protocol starts', async () => {
    const file = join(workDir, 'probe.cjs');
    writeFileSync(file, bridgeSource);
    const { spawnSync } = await import('node:child_process');
    const run = spawnSync(process.execPath, [file], {
      env: { PATH: process.env['PATH'] ?? '' },
      encoding: 'utf8',
      input: '',
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('MONIKI_ADDRESS is empty');
    expect(run.stdout).toBe('');
  });
});
