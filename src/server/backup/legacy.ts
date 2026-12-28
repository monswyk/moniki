import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename as renameAsync, rm as rmAsync } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { entryStream, openZipArchive, scanZipEntry } from './zip-reader.js';
import { streamZip, type ZipFileInput } from './zip-writer.js';

/**
 * Card S1 renamed the hierarchy level `organization` to `space`. Backups
 * written before that rename carry the level under the old names (spec 11
 * section 2.1: entity key and file `data/organizations.ndjson`,
 * `projects.organization_id`, `permissions.object_type: "organization"`)
 * in EVERY scope; only `scope.type: "organization"` is specific to
 * space-scoped archives, tenant and instance archives kept their own scope
 * type and still carried the old keys. Restore keeps accepting them all
 * (the card forbids breaking old archives; the writer never emits them
 * again and the code keeps no other old aliases).
 *
 * The mapping happens once, over the STAGED copy of the upload, before the
 * first validation pass: `normalizeLegacyArchive` rewrites the manifest,
 * renames the entity file and maps the affected row fields in place, so
 * every later reader — validation, closure gates, insert pipeline — only
 * ever sees the current format. Checksums in the rewritten manifest are
 * recomputed over the mapped bytes; unchanged entries are re-emitted from
 * the original archive, and the row count of every file is preserved.
 */

const MANIFEST_ENTRY = 'manifest.json';
const DATA_PREFIX = 'data/';
const MANIFEST_MAX_BYTES = 4 * 1024 * 1024;
const OLD_LEVEL = 'organization';
const NEW_LEVEL = 'space';
const OLD_ENTITY = 'organizations';
const NEW_ENTITY = 'spaces';

interface RawManifest {
  scope?: { type?: unknown; path?: unknown };
  entities?: Record<string, unknown>;
  files?: Array<{ path?: unknown; bytes?: unknown; sha256?: unknown; records?: unknown }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when the manifest text parses and is from before the Space rename.
 *  The detection keys on the OLD entity/file names, not on the scope type:
 *  every pre-rename scope (organization, tenant, instance) wrote
 *  `entities.organizations` and `data/organizations.ndjson`, while only
 *  space-scoped archives spelled `scope.type` as `'organization'`. */
export function isLegacyOrganizationManifest(manifestText: string): boolean {
  try {
    const raw = JSON.parse(manifestText) as RawManifest;
    if (raw.scope?.type === OLD_LEVEL) {
      return true;
    }
    if (isRecord(raw.entities) && OLD_ENTITY in raw.entities) {
      return true;
    }
    return (
      Array.isArray(raw.files) &&
      raw.files.some((file) => file.path === `${DATA_PREFIX}${OLD_ENTITY}.ndjson`)
    );
  } catch {
    return false;
  }
}

/** Maps one legacy NDJSON line to the current field names; lines that need
 *  no mapping are returned unchanged (identity marks the file clean). */
function mapLegacyRow(entityKey: string, row: Record<string, unknown>): Record<string, unknown> {
  if (entityKey === 'projects' && 'organization_id' in row) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      out[key === 'organization_id' ? 'space_id' : key] = value;
    }
    return out;
  }
  if (entityKey === 'permissions' && row.object_type === OLD_LEVEL) {
    return { ...row, object_type: NEW_LEVEL };
  }
  return row; // the old organizations rows have exactly the spaces columns
}

function bufferSource(bytes: Buffer): AsyncIterable<Buffer> {
  async function* once(): AsyncGenerator<Buffer> {
    yield bytes;
  }
  return once();
}

/** Rewrites NDJSON bytes line by line; `changed` is false when the file
 *  needed no mapping at all and its bytes are returned verbatim. */
function mapNdjsonLines(entityKey: string, bytes: Buffer): { bytes: Buffer; changed: boolean } {
  const lines = bytes.toString('utf8').split('\n');
  let changed = false;
  const mapped = lines.map((line) => {
    if (line.length === 0) {
      return line;
    }
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return line; // validation reports malformed lines
    }
    if (!isRecord(value)) {
      return line;
    }
    const row = mapLegacyRow(entityKey, value);
    if (row === value) {
      return line;
    }
    changed = true;
    return JSON.stringify(row);
  });
  return changed ? { bytes: Buffer.from(mapped.join('\n'), 'utf8'), changed } : { bytes, changed };
}

/** Builds the new manifest text: level names, entity key, file path; the
 *  caller-supplied `fixes` carry recomputed size/sha256 per (new) path. */
function rewrittenManifestText(
  raw: RawManifest,
  fixes: Map<string, { bytes: number; sha256: string }>,
): string {
  const scope = raw.scope ?? {};
  const next: RawManifest = {
    ...raw,
    scope: {
      ...scope,
      // Only the space level was renamed: a 'tenant'/'instance' scope type
      // survives the normalization untouched.
      ...(scope.type === OLD_LEVEL ? { type: NEW_LEVEL } : {}),
      ...(Array.isArray(scope.path)
        ? {
            path: (scope.path as unknown[]).map((item) =>
              isRecord(item) && item.type === OLD_LEVEL ? { ...item, type: NEW_LEVEL } : item,
            ),
          }
        : {}),
    },
  };
  if (isRecord(raw.entities) && OLD_ENTITY in raw.entities && !(NEW_ENTITY in raw.entities)) {
    const entities: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw.entities)) {
      entities[key === OLD_ENTITY ? NEW_ENTITY : key] = value;
    }
    next.entities = entities;
  }
  if (Array.isArray(raw.files)) {
    next.files = raw.files.map((file) => {
      if (typeof file.path !== 'string') {
        return file;
      }
      const path =
        file.path === `${DATA_PREFIX}${OLD_ENTITY}.ndjson`
          ? `${DATA_PREFIX}${NEW_ENTITY}.ndjson`
          : file.path;
      const fix = fixes.get(path);
      if (fix === undefined && path === file.path) {
        return file;
      }
      return { ...file, path, ...fix };
    });
  }
  return `${JSON.stringify(next, null, 2)}\n`;
}

/**
 * When `archivePath` stages a pre-rename archive, rewrite it in place to the
 * current format and return true. Returns false when the archive already
 * uses the current names (the normal path: one manifest read, nothing
 * rewritten). `maxBytes` mirrors the restore limit so a decompression bomb
 * cannot expand through this early read — the same number the later
 * validation pass enforces.
 */
export async function normalizeLegacyArchive(
  archivePath: string,
  maxBytes: number,
): Promise<boolean> {
  const source = await openZipArchive(archivePath);
  const total = [...source.entries.values()].reduce((sum, e) => sum + e.uncompressedSize, 0);
  if (total > maxBytes) {
    // Not ours to report: validation throws the identical restore-limit
    // error right after; rewriting a bomb is never wanted.
    return false;
  }
  if (!source.entries.has(MANIFEST_ENTRY)) {
    return false;
  }
  let manifestText = '';
  await scanZipEntry(source, MANIFEST_ENTRY, {
    maxUncompressed: MANIFEST_MAX_BYTES,
    onChunk: (chunk) => {
      manifestText += chunk.toString('utf8');
    },
  });
  if (!isLegacyOrganizationManifest(manifestText)) {
    return false;
  }
  const raw = JSON.parse(manifestText) as RawManifest;

  // Phase 1: read and map the affected entity files.
  const mapped = new Map<string, Buffer>();
  const fixes = new Map<string, { bytes: number; sha256: string }>();
  const affected: ReadonlyArray<readonly [string, string]> = [
    [`${DATA_PREFIX}${OLD_ENTITY}.ndjson`, `${DATA_PREFIX}${NEW_ENTITY}.ndjson`],
    [`${DATA_PREFIX}projects.ndjson`, `${DATA_PREFIX}projects.ndjson`],
    [`${DATA_PREFIX}permissions.ndjson`, `${DATA_PREFIX}permissions.ndjson`],
  ];
  for (const [entryPath, outPath] of affected) {
    if (!source.entries.has(entryPath)) {
      continue;
    }
    const chunks: Buffer[] = [];
    await scanZipEntry(source, entryPath, {
      maxUncompressed: maxBytes,
      onChunk: (chunk) => {
        chunks.push(Buffer.from(chunk));
      },
    });
    let out: Buffer = Buffer.concat(chunks);
    if (entryPath !== outPath) {
      out = Buffer.from(out); // pure rename: the columns already match
    } else {
      const entityKey = outPath.slice(DATA_PREFIX.length, -'.ndjson'.length);
      out = mapNdjsonLines(entityKey, out).bytes;
    }
    mapped.set(outPath, out);
    fixes.set(outPath, {
      bytes: out.byteLength,
      sha256: createHash('sha256').update(out).digest('hex'),
    });
  }
  mapped.set(MANIFEST_ENTRY, Buffer.from(rewrittenManifestText(raw, fixes), 'utf8'));

  // Phase 2: repack — changed entries from memory, unchanged ones streamed
  // straight out of the original archive.
  const replaced = new Set<string>([MANIFEST_ENTRY, ...affected.map(([from]) => from)]);
  const keepNames = [...source.entries.keys()].filter(
    (name) => !replaced.has(name) && !mapped.has(name),
  );
  async function* inputs(): AsyncGenerator<ZipFileInput> {
    yield { name: MANIFEST_ENTRY, source: bufferSource(mapped.get(MANIFEST_ENTRY)!) };
    for (const [name, bytes] of mapped) {
      if (name !== MANIFEST_ENTRY) {
        yield { name, source: bufferSource(bytes) };
      }
    }
    for (const name of keepNames) {
      const { stream } = await entryStream(source, name, { maxUncompressed: maxBytes });
      yield { name, source: stream as unknown as AsyncIterable<Buffer> };
    }
  }
  // Staged next to the source: rename() must stay on one filesystem.
  const tmpPath = join(dirname(archivePath), `.normalize-legacy-${process.pid}-${Date.now()}.zip`);
  try {
    await pipeline(streamZip(inputs(), Date.now()), createWriteStream(tmpPath));
    await renameAsync(tmpPath, archivePath);
  } catch (error) {
    await rmAsync(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return true;
}
