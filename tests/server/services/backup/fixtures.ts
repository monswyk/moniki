/**
 * Shared world for the backup export tests (card BR1). Two tenants with a
 * full content subtree in the first one, deliberately messy: soft-deleted
 * books/pages, draft pages, image-bearing content_json, a user who is only a
 * grant principal (no membership), a foreign tenant, and rows in every table
 * the backup must NEVER contain (sessions, api_tokens, invitations, Yjs live
 * state, templates, links, settings, import jobs — spec 11 section 3).
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Kysely } from 'kysely';
import { newId } from '../../../../src/server/db/util.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { Database } from '../../../../src/server/db/schema.js';
import { FsStorage } from '../../../../src/server/storage/fs.js';

/** Fixed base clock; the +123 exercises the non-zero millisecond ISO form. */
export const T0 = Date.parse('2026-12-01T10:00:00Z');
const T1 = T0 + 123;

export interface BackupWorld {
  dataDir: string;
  storage: FsStorage;
  t1: string;
  t2: string;
  u1: string;
  u2: string;
  u3: string;
  u4: string;
  u5: string;
  u6: string;
  org1: string;
  org2: string;
  orgX: string;
  proj1: string;
  proj2: string;
  projX: string;
  b1: string;
  b2: string;
  b3: string;
  b4: string;
  bX: string;
  c1: string;
  c2: string;
  c4: string;
  p1: string;
  p1c: string;
  p2: string;
  p3: string;
  p4: string;
  pX: string;
  a1: string;
  a2: string;
  g1: string;
  g2: string;
}

export const ATTACHMENT_A1_BYTES = Buffer.from('PNG-like bytes for diagram.png');
export const ATTACHMENT_A2_BYTES = Buffer.from('PDF-like bytes for notes.pdf');

export async function createBackupWorld(db: Kysely<Database>): Promise<BackupWorld> {
  const dataDir = await mkdtemp(join(tmpdir(), 'moniki-backup-'));
  const storage = new FsStorage(dataDir);
  const id = {
    t1: newId(),
    t2: newId(),
    u1: newId(),
    u2: newId(),
    u3: newId(),
    u4: newId(),
    u5: newId(),
    u6: newId(),
    org1: newId(),
    org2: newId(),
    orgX: newId(),
    proj1: newId(),
    proj2: newId(),
    projX: newId(),
    b1: newId(),
    b2: newId(),
    b3: newId(),
    b4: newId(),
    bX: newId(),
    c1: newId(),
    c2: newId(),
    c4: newId(),
    p1: newId(),
    p1c: newId(),
    p2: newId(),
    p3: newId(),
    p4: newId(),
    pX: newId(),
    a1: newId(),
    a2: newId(),
    g1: newId(),
    g2: newId(),
  };
  const {
    t1,
    t2,
    u1,
    u2,
    u3,
    u4,
    u5,
    u6,
    org1,
    org2,
    orgX,
    proj1,
    proj2,
    projX,
    b1,
    b2,
    b3,
    b4,
    bX,
    c1,
    c2,
    c4,
    p1,
    p1c,
    p2,
    p3,
    p4,
    pX,
    a1,
    a2,
    g1,
    g2,
  } = id;

  // Tenants (instance-level table).
  for (const [tid, key, name] of [
    [t1, 'acme', 'Acme'],
    [t2, 'globex', 'Globex'],
  ] as const) {
    await db
      .insertInto('tenants')
      .values({ id: tid, key, name, status: 'active', created_at: T0, updated_at: T1 })
      .execute();
  }

  // Users. u1 tenant admin t1, u2 editor user, u3 tenant admin t2, u4 grant
  // principal WITHOUT a membership, u5 instance admin, u6 instance-only orphan.
  const users: Array<[string, string, boolean]> = [
    [u1, 'admin@acme.example', false],
    [u2, 'editor@acme.example', false],
    [u3, 'admin@globex.example', false],
    [u4, 'grantee@outside.example', false],
    [u5, 'root@example.com', true],
    [u6, 'orphan@example.com', false],
  ];
  for (const [uid, email, instanceAdmin] of users) {
    await db
      .insertInto('users')
      .values({
        id: uid,
        email,
        name: email.split('@')[0]!,
        password_hash: `argon2id-test-hash-for-${email}`,
        locale: 'en',
        is_instance_admin: instanceAdmin,
        created_at: T0,
        updated_at: T1,
      })
      .execute();
  }

  // Memberships.
  for (const [tenantId, userId, role] of [
    [t1, u1, 'admin'],
    [t1, u2, 'user'],
    [t1, u5, 'user'],
    [t2, u3, 'admin'],
  ] as const) {
    await scoped(db, tenantId)
      .insertInto('tenant_members', {
        id: newId(),
        user_id: userId,
        role,
        created_at: T0,
        updated_at: T1,
      })
      .execute();
  }

  // Groups and membership.
  for (const [tenantId, gid, name, by] of [
    [t1, g1, 'Docs', u1],
    [t2, g2, 'Globex Ops', u3],
  ] as const) {
    await scoped(db, tenantId)
      .insertInto('groups', {
        id: gid,
        name,
        created_at: T0,
        updated_at: T1,
        created_by: by,
      })
      .execute();
  }
  await scoped(db, t1)
    .insertInto('group_members', {
      id: newId(),
      group_id: g1,
      user_id: u2,
      created_at: T0,
      updated_at: T1,
      created_by: u1,
    })
    .execute();

  // Organizations / projects / books.
  for (const [tenantId, oid, key, name, by, deleted] of [
    [t1, org1, 'eng', 'Acme Engineering', u1, null],
    [t1, org2, 'other', 'Other Org', u1, null],
    [t2, orgX, 'gx', 'Globex Engineering', u3, null],
  ] as const) {
    await scoped(db, tenantId)
      .insertInto('organizations', {
        id: oid,
        key,
        name,
        position: 0,
        created_at: T0,
        updated_at: T1,
        created_by: by,
        deleted_at: deleted,
      })
      .execute();
  }
  for (const [tenantId, pid, org, key, name, by] of [
    [t1, proj1, org1, 'handbook', 'Handbook Project', u1],
    [t1, proj2, org2, 'misc', 'Misc Project', u1],
    [t2, projX, orgX, 'gx', 'Globex Project', u3],
  ] as const) {
    await scoped(db, tenantId)
      .insertInto('projects', {
        id: pid,
        organization_id: org,
        key,
        name,
        position: 0,
        created_at: T0,
        updated_at: T1,
        created_by: by,
      })
      .execute();
  }
  for (const [tenantId, bid, project, name, by, deleted] of [
    [t1, b1, proj1, 'Release Handbook', u1, null],
    [t1, b2, proj1, 'Second Book', u2, null],
    [t1, b3, proj2, 'Other Book', u1, null],
    [t1, b4, proj1, 'Trashed Book', u1, T0],
    [t2, bX, projX, 'Globex Book', u3, null],
  ] as const) {
    await scoped(db, tenantId)
      .insertInto('books', {
        id: bid,
        project_id: project,
        name,
        is_public: false,
        position: 0,
        created_at: T0,
        updated_at: T1,
        created_by: by,
        deleted_at: deleted,
      })
      .execute();
  }
  for (const [tenantId, cid, book, title, by] of [
    [t1, c1, b1, 'Getting Started', u1],
    [t1, c2, b2, 'Second Chapter', u2],
    [t1, c4, b4, 'Setup', u1],
  ] as const) {
    await scoped(db, tenantId)
      .insertInto('chapters', {
        id: cid,
        book_id: book,
        title,
        position: 0,
        created_at: T0,
        updated_at: T1,
        created_by: by,
      })
      .execute();
  }

  // Pages (drafts and trash included; p1 embeds attachment a1).
  const P1_CONTENT = JSON.stringify({
    type: 'doc',
    content: [{ type: 'image', attachmentId: a1 }],
  });
  const pages: Array<
    readonly [
      string,
      string,
      string,
      string | null,
      string,
      string,
      string,
      string | null,
      string | null,
      number | null,
    ]
  > = [
    // [tenant, id, book, chapter, slug, title, author, parent, content, deleted]
    [t1, p1, b1, c1, 'install', 'Install', u1, null, P1_CONTENT, null],
    [t1, p1c, b1, c1, 'install-notes', 'Install Notes', u2, p1, null, null],
    [t1, p2, b2, c2, 'draft-page', 'Draft Page', u2, null, '{}', null],
    [t1, p3, b1, c1, 'old-deleted', 'Old Deleted', u1, null, '{}', T0],
    // p4 lives in b4 (deleted with the project round trip) — its chapter must
    // belong to b4 as well, otherwise deleting b1's chapters would cascade it
    // away long before any restore could observe it.
    [t1, p4, b4, c4, 'doomed', 'Doomed Page', u1, null, '{}', null],
    [t2, pX, bX, null, 'globex-page', 'Globex Page', u3, null, '{}', null],
  ];
  for (const [
    tenantId,
    pid,
    book,
    chapter,
    slug,
    title,
    author,
    parent,
    content,
    deleted,
  ] of pages) {
    await scoped(db, tenantId)
      .insertInto('pages', {
        id: pid,
        book_id: book,
        chapter_id: chapter,
        parent_page_id: parent,
        title,
        slug,
        content_json: content,
        version: 1,
        status: slug === 'install' || slug === 'old-deleted' ? 'published' : 'draft',
        position: 0,
        created_at: T0,
        updated_at: T1,
        created_by: author,
        deleted_at: deleted,
      })
      .execute();
  }
  // Versions: two for p1 (the page carries version 2), one each for p2 and pX.
  await scoped(db, t1)
    .insertInto('page_versions', {
      id: newId(),
      page_id: p1,
      version: 1,
      title: 'Install',
      content_json: '{"type":"doc"}',
      author_id: u2,
      source: 'ui',
      created_at: T0,
      updated_at: T1,
      created_by: u2,
    })
    .execute();
  await scoped(db, t1)
    .insertInto('page_versions', {
      id: newId(),
      page_id: p1,
      version: 2,
      title: 'Install',
      content_json: P1_CONTENT,
      author_id: u1,
      source: 'ui',
      created_at: T0,
      updated_at: T1,
      created_by: u1,
    })
    .execute();
  await scoped(db, t1)
    .insertInto('page_versions', {
      id: newId(),
      page_id: p2,
      version: 1,
      title: 'Draft Page',
      content_json: '{}',
      author_id: null,
      source: 'import',
      created_at: T0,
      updated_at: T1,
      created_by: u2,
    })
    .execute();
  await scoped(db, t2)
    .insertInto('page_versions', {
      id: newId(),
      page_id: pX,
      version: 1,
      title: 'Globex Page',
      content_json: '{}',
      author_id: u3,
      source: 'ui',
      created_at: T0,
      updated_at: T1,
      created_by: u3,
    })
    .execute();

  // Comments (thread on p1).
  const cm1 = newId();
  await scoped(db, t1)
    .insertInto('comments', {
      id: cm1,
      page_id: p1,
      author_id: u1,
      body: 'First inline comment',
      quote: 'Install',
      resolved: false,
      created_at: T0,
      updated_at: T1,
      created_by: u1,
    })
    .execute();
  await scoped(db, t1)
    .insertInto('comments', {
      id: newId(),
      page_id: p1,
      parent_comment_id: cm1,
      author_id: u2,
      body: 'Reply in the same thread',
      resolved: false,
      created_at: T0,
      updated_at: T1,
      created_by: u2,
    })
    .execute();

  // Attachments: bytes first, then the rows (real storage keys).
  const keyA1 = `${t1}/${a1.slice(0, 2)}/${a1}-diagram.png`;
  const keyA2 = `${t1}/${a2.slice(0, 2)}/${a2}-notes.pdf`;
  const putA1 = await storage.put(keyA1, ATTACHMENT_A1_BYTES);
  const putA2 = await storage.put(keyA2, ATTACHMENT_A2_BYTES);
  await scoped(db, t1)
    .insertInto('attachments', {
      id: a1,
      page_id: p1,
      filename: 'diagram.png',
      mime: 'image/png',
      size: putA1.size,
      storage_key: keyA1,
      sha256: putA1.sha256,
      created_at: T0,
      updated_at: T1,
      created_by: u1,
    })
    .execute();
  await scoped(db, t1)
    .insertInto('attachments', {
      id: a2,
      page_id: p2,
      filename: 'notes.pdf',
      mime: 'application/pdf',
      size: putA2.size,
      storage_key: keyA2,
      sha256: putA2.sha256,
      created_at: T0,
      updated_at: T1,
      created_by: u2,
    })
    .execute();

  // Permission grants.
  const grants: Array<
    readonly [
      string,
      'user' | 'group',
      string,
      'book' | 'project' | 'organization',
      string,
      'admin' | 'editor' | 'reader',
    ]
  > = [
    [t1, 'user', u2, 'book', b1, 'reader'],
    [t1, 'group', g1, 'project', proj1, 'editor'],
    [t1, 'user', u4, 'book', b2, 'reader'],
    [t1, 'user', u1, 'organization', org1, 'admin'],
    [t2, 'user', u3, 'book', bX, 'admin'],
  ];
  for (const [tenantId, ptype, principal, otype, objectId, role] of grants) {
    await scoped(db, tenantId)
      .insertInto('permissions', {
        id: newId(),
        object_type: otype,
        object_id: objectId,
        principal_type: ptype,
        principal_id: principal,
        role,
        created_at: T0,
        updated_at: T1,
        created_by: u1,
      })
      .execute();
  }

  // Rows in every never-exported table (spec 11 section 3): their presence
  // is the positive control for the "excluded entities absent" assertions.
  await scoped(db, t1)
    .insertInto('sessions', {
      id: newId(),
      user_id: u1,
      expires_at: T0 + 86_400_000,
      data: '{}',
      created_at: T0,
      updated_at: T0,
    })
    .execute();
  await scoped(db, t1)
    .insertInto('api_tokens', {
      id: newId(),
      user_id: u1,
      name: 'ci-token',
      token_hash: '0'.repeat(64),
      last_used_at: null,
      expires_at: null,
      access: 'full',
      created_at: T0,
      updated_at: T0,
    })
    .execute();
  await db
    .insertInto('invitations')
    .values({
      id: newId(),
      tenant_id: t1,
      email: 'invited@acme.example',
      role: 'user',
      token_hash: '1'.repeat(64),
      invited_by: u1,
      expires_at: T0 + 86_400_000,
      accepted_at: null,
      created_at: T0,
    })
    .execute();
  await db
    .insertInto('page_collab_state')
    .values({ page_id: p1, tenant_id: t1, ydoc: new Uint8Array([1, 2, 3]), updated_at: T0 })
    .execute();
  await scoped(db, t1)
    .insertInto('templates', {
      id: newId(),
      project_id: null,
      name: 'Standard page',
      content_json: '{}',
      created_at: T0,
      updated_at: T0,
    })
    .execute();
  await scoped(db, t1)
    .insertInto('links', {
      id: newId(),
      tenant_id: t1,
      from_page_id: p1,
      target_type: 'page',
      target_id: p2,
      anchor: null,
      created_at: T0,
      updated_at: T0,
    })
    .execute();
  await db
    .insertInto('tenant_settings')
    .values({ tenant_id: t1, settings: '{}', updated_at: T0 })
    .execute();
  await db
    .insertInto('user_preferences')
    .values({ user_id: u1, tenant_id: t1, prefs: '{}', updated_at: T0 })
    .execute();
  await scoped(db, t1)
    .insertInto('import_jobs', {
      id: newId(),
      source: 'markdown',
      target_type: 'book',
      target_id: b1,
      status: 'completed',
      log: null,
      created_at: T0,
      updated_at: T0,
    })
    .execute();

  return {
    dataDir,
    storage,
    ...id,
  };
}
