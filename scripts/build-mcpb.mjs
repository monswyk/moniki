#!/usr/bin/env node
/**
 * Packs the Claude Desktop extension (card F8, docs/spec/06 "Desktop
 * extension") into dist/web/downloads/moniki.mcpb.
 *
 * A .mcpb is a zip archive with manifest.json at its root plus the server
 * files (docs: modelcontextprotocol/mcpb MANIFEST.md, manifest_version 0.3).
 * The bridge is bundled by esbuild into one self-contained server/index.js —
 * the package carries no node_modules and Claude Desktop runs it with its own
 * Node.js runtime. The manifest version is always the package.json version.
 *
 * Exported so tests can bundle the bridge into a scratch directory and drive
 * it as a child process without building the whole web client.
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { zipSync } from 'fflate';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Bundles the bridge to a single CJS file and returns its source. */
export function bundleBridge() {
  const result = buildSync({
    entryPoints: [join(packageRoot, 'desktop-extension', 'src', 'index.ts')],
    bundle: true,
    platform: 'node',
    target: 'node18',
    format: 'cjs',
    legalComments: 'none',
    write: false,
  });
  const text = result.outputFiles[0]?.text;
  if (typeof text !== 'string') {
    throw new Error('esbuild produced no output for the bridge');
  }
  return text;
}

/** The staged extension files exactly as they go into the archive. */
export function extensionFiles() {
  const manifest = JSON.parse(
    readFileSync(join(packageRoot, 'desktop-extension', 'manifest.json'), 'utf8'),
  );
  manifest.version = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version;
  return {
    'manifest.json': Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
    'server/index.js': Buffer.from(bundleBridge(), 'utf8'),
    // Brand icon (docs/spec/design README §Brand), shipped as 1x PNG.
    'icon.png': readFileSync(join(packageRoot, 'public', 'icon-512.png')),
  };
}

/** Deterministic zip (fixed mtimes) so repeated builds are byte-identical. */
const ZIP_EPOCH = new Date(Date.UTC(1980, 0, 1));

export function packExtension(outFile) {
  const files = extensionFiles();
  const entries = {};
  for (const [name, data] of Object.entries(files)) {
    entries[name] = [data, { level: 6, mtime: ZIP_EPOCH }];
  }
  const zip = zipSync(entries, { level: 6 });
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, zip);
  return { outFile, files: Object.keys(files) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const target = join(packageRoot, 'dist', 'web', 'downloads', 'moniki.mcpb');
  const { files } = packExtension(target);
  console.log(`moniki.mcpb -> ${target} (${files.join(', ')})`);
}
