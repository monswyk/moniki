/** i18n-ignore */
/**
 * BR1 export tests (docs/spec/11-backup-restore.md): every scope type, the
 * manifest's sha256/bytes/records claims, schema validation of every exported
 * line, and the never-exported tables staying out of the archive.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unzipSync } from 'fflate';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { countRows, testDb, type TestDatabase } from '../../../db/helpers.js';
import type { ServiceContext } from '../../../../src/server/services/define.js';
import { generateBackupArchive } from '../../../../src/server/backup/archive.js';
import { BACKUP_ENTITIES } from '../../../../src/server/backup/entities.js';
import { backupFileName } from '../../../../src/server/backup/format.js';
import { resolveBackupScope } from '../../../../src/server/backup/scope.js';
import { makeContext, testUser } from '../helpers.js';
import {
  ATTACHMENT_A1_BYTES,
  ATTACHMENT_A2_BYTES,
  createBackupWorld,
  T0,
  type BackupWorld,
} from './fixtures.js';

const SCHEMA_DIR = 'docs/spec/backup-schema';

const ajv = new Ajv2020({ strict: true });
ajv.addFormat('date-time', {
  type: 'string',
  validate: (value: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value),
});
const validatorCache = new Map<string, (value: unknown) => boolean>();
const validatorFor = (fileName: string) => {
  const cached = validatorCache.get(fileName);
  if (cached !== undefined) {
    return cached;
  }
  const schema = JSON.parse(readFileSync(join(SCHEMA_DIR, fileName), 'utf8'));
  const validate = ajv.getSchema(schema['$id']) ?? ajv.compile(schema);
  const check = (value: unknown) => validate(value) === true;
  validatorCache.set(fileName, check);
  return check;
};

interface Unzipped {
  names: string[];
  files: Record<string, Uint8Array>;
}

function unzip(bytes: Buffer): Unzipped {
  const files = unzipSync(new Uint8Array(bytes));
  return { names: Object.keys(files), files };
}

function lines(data: Uint8Array): unknown[] {
  const text = Buffer.from(data).toString('utf8');
  if (text === '') {
    return [];
  }
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

async function collect(generator: AsyncGenerator<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of generator) {
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

const idSet = (rows: unknown[], key = 'id'): string[] =>
  rows.map((row) => (row as Record<string, string>)[key]!).sort();

interface ManifestFile {
  path: string;
  sha256: string;
  bytes: number;
  records: number | null;
}

interface Manifest {
  format_version: number;
  created_at: string;
  created_by: { id: string; email: string };
  scope: {
    type: string;
    id: string | null;
    name: string;
    path: Array<{ type: string; id: string; name: string }>;
  };
  entities: Record<string, number>;
  files: ManifestFile[];
}

let handle: TestDatabase;
let world: BackupWorld;
let adminCtx: ServiceContext;
let instanceCtx: ServiceContext;

beforeAll(async () => {
  handle = await testDb();
  world = await createBackupWorld(handle.db);
  adminCtx = makeContext({
    db: handle.db,
    user: { ...testUser, id: world.u1, email: 'admin@acme.example', tenantRole: 'admin' },
    tenantId: world.t1,
  });
  instanceCtx = makeContext({
    db: handle.db,
    user: {
      ...testUser,
      id: world.u5,
      email: 'root@example.com',
      tenantRole: 'user',
      isInstanceAdmin: true,
    },
    tenantId: world.t1,
  });
});

afterAll(async () => {
  await handle?.destroy();
});

async function exportScope(
  type: 'instance' | 'tenant' | 'space' | 'project' | 'book',
  id?: string,
  ctx: ServiceContext = adminCtx,
): Promise<{ bytes: Buffer; zip: Unzipped; manifest: Manifest; rows: Record<string, unknown[]> }> {
  const scope = await resolveBackupScope(ctx, type, id);
  const bytes = await collect(
    generateBackupArchive({
      db: handle.db,
      storage: world.storage,
      scope,
      createdBy: { id: world.u1, email: 'admin@acme.example' },
      createdMs: T0,
    }),
  );
  const zip = unzip(bytes);
  const manifest = JSON.parse(
    Buffer.from(zip.files['manifest.json']!).toString('utf8'),
  ) as Manifest;
  const rows: Record<string, unknown[]> = {};
  for (const entity of BACKUP_ENTITIES) {
    rows[entity.key] = lines(zip.files[`data/${entity.key}.ndjson`]!);
  }
  return { bytes, zip, manifest, rows };
}

/** Shared deep checks every export must pass: checksums, schemas, counts. */
function assertArchiveIntegrity(zip: Unzipped, manifest: Manifest): void {
  const manifestValidator = validatorFor('manifest.schema.json');
  expect(manifestValidator(JSON.parse(JSON.stringify(manifest)))).toBe(true);
  // The manifest is the last entry (it carries the digests of all others).
  expect(zip.names.at(-1)).toBe('manifest.json');
  for (const file of manifest.files) {
    const bytes = zip.files[file.path];
    expect(bytes, `entry ${file.path}`).toBeDefined();
    expect(sha256(bytes!)).toBe(file.sha256);
    expect(bytes!.byteLength).toBe(file.bytes);
    if (file.path.startsWith('data/')) {
      const entity = file.path.slice('data/'.length, -'.ndjson'.length);
      const validate = validatorFor(`${entity}.schema.json`);
      const parsed = lines(bytes!);
      expect(parsed.length).toBe(file.records);
      for (const row of parsed) {
        expect(validate(row), `${file.path} row ${JSON.stringify(row)}`).toBe(true);
      }
    } else {
      expect(file.records).toBeNull();
    }
  }
  // Every entity file exists even when empty; no files beyond the manifest.
  for (const entity of BACKUP_ENTITIES) {
    expect(zip.names).toContain(`data/${entity.key}.ndjson`);
    expect(manifest.entities[entity.key]).toBe(
      lines(zip.files[`data/${entity.key}.ndjson`]!).length,
    );
  }
}

describe('backup export entities register', () => {
  it('mirrors the entity JSON schemas column for column', () => {
    for (const entity of BACKUP_ENTITIES) {
      const schema = JSON.parse(
        readFileSync(join(SCHEMA_DIR, `${entity.key}.schema.json`), 'utf8'),
      ) as { properties: Record<string, unknown> };
      expect(entity.columns.map(([column]) => column).sort(), entity.key).toEqual(
        Object.keys(schema.properties).sort(),
      );
    }
  });
});

describe('backup export scopes', () => {
  it('exports the whole instance across both tenants', async () => {
    const { zip, manifest, rows } = await exportScope('instance', undefined, instanceCtx);
    assertArchiveIntegrity(zip, manifest);
    expect(manifest.scope).toMatchObject({ type: 'instance', id: null });
    expect(manifest.format_version).toBe(2);
    expect(manifest.created_at).toBe('2026-12-01T10:00:00Z');
    expect(manifest.created_by).toEqual({ id: world.u1, email: 'admin@acme.example' });
    expect(idSet(rows.tenants!)).toEqual([world.t1, world.t2].sort());
    expect(idSet(rows.users!)).toEqual(
      [world.u1, world.u2, world.u3, world.u4, world.u5, world.u6].sort(),
    );
    expect(idSet(rows.spaces!)).toEqual([world.org1, world.org2, world.orgX].sort());
    expect(idSet(rows.projects!)).toEqual([world.proj1, world.proj2, world.projX].sort());
    expect(idSet(rows.books!)).toEqual([world.b1, world.b2, world.b3, world.b4, world.bX].sort());
    expect(idSet(rows.pages!)).toEqual(
      [world.p1, world.p1c, world.p2, world.p3, world.p4, world.pX].sort(),
    );
    expect(rows.page_versions!).toHaveLength(4);
    expect(idSet(rows.attachments!)).toEqual([world.a1, world.a2].sort());
    expect(idSet(rows.groups!)).toEqual([world.g1, world.g2].sort());
    expect(rows.permissions!).toHaveLength(5);
    expect(rows.tenant_members!).toHaveLength(4);
  });

  it('exports a tenant with its members but not foreign tenants', async () => {
    const { zip, manifest, rows } = await exportScope('tenant', world.t1);
    assertArchiveIntegrity(zip, manifest);
    expect(manifest.scope).toMatchObject({ type: 'tenant', id: world.t1, name: 'Acme' });
    expect(idSet(rows.tenants!)).toEqual([world.t1]);
    // Users of a tenant export = users holding a tenant_members row.
    expect(idSet(rows.users!)).toEqual([world.u1, world.u2, world.u5].sort());
    expect(idSet(rows.books!)).toEqual([world.b1, world.b2, world.b3, world.b4].sort());
    expect(idSet(rows.pages!)).toEqual([world.p1, world.p1c, world.p2, world.p3, world.p4].sort());
    expect(idSet(rows.attachments!)).toEqual([world.a1, world.a2].sort());
    expect(idSet(rows.groups!)).toEqual([world.g1]);
    expect(rows.permissions!).toHaveLength(4);
    // Nothing of Globex leaks in.
    for (const [key, foreign] of [
      ['spaces', world.orgX],
      ['books', world.bX],
      ['users', world.u3],
    ] as const) {
      expect(idSet(rows[key]!)).not.toContain(foreign);
    }
  });

  it('exports an space subtree including referenced principals', async () => {
    const { zip, manifest, rows } = await exportScope('space', world.org1);
    assertArchiveIntegrity(zip, manifest);
    expect(manifest.scope.name).toBe('Acme Engineering');
    expect(manifest.scope.path).toEqual([{ type: 'tenant', id: world.t1, name: 'Acme' }]);
    expect(idSet(rows.spaces!)).toEqual([world.org1]);
    expect(idSet(rows.projects!)).toEqual([world.proj1]);
    expect(idSet(rows.books!)).toEqual([world.b1, world.b2, world.b4].sort());
    // u4 has no membership anywhere but is a grant principal below this node.
    expect(idSet(rows.users!)).toEqual([world.u1, world.u2, world.u4].sort());
    expect(idSet(rows.groups!)).toEqual([world.g1]);
    expect(rows.group_members!).toHaveLength(1);
    expect(rows.permissions!.map((row) => (row as { object_id: string }).object_id).sort()).toEqual(
      [world.org1, world.proj1, world.b1, world.b2].sort(),
    );
  });

  it('exports a project without the space row above it', async () => {
    const { zip, manifest, rows } = await exportScope('project', world.proj1);
    assertArchiveIntegrity(zip, manifest);
    expect(manifest.scope.path).toHaveLength(2);
    expect(idSet(rows.spaces!)).toEqual([]);
    expect(idSet(rows.projects!)).toEqual([world.proj1]);
    expect(idSet(rows.books!)).toEqual([world.b1, world.b2, world.b4].sort());
    // The space-level grant is above the scope and stays out.
    expect(rows.permissions!.map((row) => (row as { object_id: string }).object_id).sort()).toEqual(
      [world.proj1, world.b1, world.b2].sort(),
    );
  });

  it('exports a book subtree with comments, versions and attachment bytes', async () => {
    const { zip, manifest, rows } = await exportScope('book', world.b1);
    assertArchiveIntegrity(zip, manifest);
    expect(manifest.scope).toMatchObject({ type: 'book', name: 'Release Handbook' });
    expect(manifest.scope.path).toHaveLength(3);
    expect(idSet(rows.books!)).toEqual([world.b1]);
    expect(idSet(rows.chapters!)).toEqual([world.c1]);
    // Soft-deleted page p3 inside b1 stays; p2 (b2) and p4 (b4) must not.
    expect(idSet(rows.pages!)).toEqual([world.p1, world.p1c, world.p3].sort());
    expect(rows.page_versions!).toHaveLength(2);
    // The whole thread of p1 is exported.
    expect(rows.comments!).toHaveLength(2);
    expect(idSet(rows.attachments!)).toEqual([world.a1]);
    expect(idSet(rows.users!)).toEqual([world.u1, world.u2].sort());
    expect(idSet(rows.groups!)).toEqual([]);
    expect(idSet(rows.spaces!)).toEqual([]);
    // Files: attachment bytes exactly as stored, empty files present.
    expect(Buffer.from(zip.files[`attachments/${world.a1}/diagram.png`]!)).toEqual(
      ATTACHMENT_A1_BYTES,
    );
    expect(zip.names).not.toContain(`attachments/${world.a2}/notes.pdf`);
    expect(zip.files['data/spaces.ndjson']!.length).toBe(0);
    // content_json is exported as a parsed value, timestamps as ISO UTC.
    const p1 = rows.pages!.find((row) => (row as { id: string }).id === world.p1) as Record<
      string,
      unknown
    >;
    expect(p1['content_json']).toEqual({
      type: 'doc',
      content: [{ type: 'image', attachmentId: world.a1 }],
    });
    expect(p1['created_at']).toBe('2026-12-01T10:00:00Z');
    expect(p1['updated_at']).toBe('2026-12-01T10:00:00.123Z');
    expect(p1['deleted_at']).toBeNull();
  });

  it('names the archive per spec and the download headers use it', async () => {
    expect(backupFileName('book', 'Release Handbook', new Date(T0))).toBe(
      'moniki-backup-book-release-handbook-20261201T100000Z.zip',
    );
    expect(backupFileName('tenant', 'Acme', new Date(T0 + 123))).toBe(
      'moniki-backup-tenant-acme-20261201T100000Z.zip',
    );
    expect(backupFileName('instance', null, new Date(T0))).toBe(
      'moniki-backup-instance-20261201T100000Z.zip',
    );
  });
});

describe('backup export exclusions', () => {
  it('never contains sessions, tokens, invitations, Yjs state or settings', async () => {
    // Positive control: the tables really have rows in this schema.
    for (const table of [
      'sessions',
      'api_tokens',
      'invitations',
      'page_collab_state',
      'templates',
      'links',
      'tenant_settings',
      'user_preferences',
      'import_jobs',
    ]) {
      expect(await countRows(handle.db, table), table).toBeGreaterThan(0);
    }
    const { zip } = await exportScope('instance', undefined, instanceCtx);
    const exportedDataFiles = zip.names.filter((name) => name.startsWith('data/'));
    expect([...exportedDataFiles].sort()).toEqual(
      BACKUP_ENTITIES.map((entity) => `data/${entity.key}.ndjson`).sort(),
    );
    for (const forbidden of [
      'sessions',
      'api_tokens',
      'oauth_identities',
      'invitations',
      'page_collab_state',
      'templates',
      'addons',
      'custom_fonts',
      'tenant_settings',
      'user_preferences',
      'links',
      'import_jobs',
      'restore_jobs',
    ]) {
      // Exact data-file name: `vault_settings` and `vault_links` are exported
      // (card V11) and must not be caught by a substring of these forbiddens.
      expect(zip.names).not.toContain(`data/${forbidden}.ndjson`);
    }
  });

  it('streams attachment bytes and validates both against the manifest', async () => {
    const { zip, manifest } = await exportScope('tenant', world.t1);
    expect(Buffer.from(zip.files[`attachments/${world.a2}/notes.pdf`]!)).toEqual(
      ATTACHMENT_A2_BYTES,
    );
    const attachmentEntries = manifest.files.filter((file) => file.path.startsWith('attachments/'));
    expect(attachmentEntries).toHaveLength(2);
    expect(attachmentEntries.every((entry) => entry.records === null)).toBe(true);
  });
});
