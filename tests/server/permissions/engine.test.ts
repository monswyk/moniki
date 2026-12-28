import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { scoped } from '../../../src/server/db/repositories/scoped.js';
import type {
  Database,
  ObjectRole,
  PermissionObjectType,
  PrincipalType,
} from '../../../src/server/db/schema.js';
import type { DatabaseHandle } from '../../../src/server/db/index.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import {
  effectiveRole,
  engineChecker,
  listReadableBookIds,
  type RoleObjectType,
} from '../../../src/server/permissions/engine.js';
import type { ServiceContext, ServiceUser } from '../../../src/server/services/define.js';
import { NotFoundError } from '../../../src/server/services/errors.js';
import { testDb } from '../../db/helpers.js';
import { makeContext } from '../services/helpers.js';

interface World {
  handle: DatabaseHandle;
  db: Kysely<Database>;
  tenantId: string;
  spaceId: string;
  projectId: string;
  bookId: string;
  chapterId: string;
  pageId: string;
}

let world: World;

/** Collision-safe seed suffix: consecutive UUIDv7 ids share their time prefix. */
function suffix(): string {
  return randomBytes(4).toString('hex');
}

// ---------------------------------------------------------------- seeding

async function newTenant(db: Kysely<Database>, key: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('tenants')
    .values({
      id,
      key,
      name: `Tenant ${key}`,
      status: 'active',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function addOrg(db: Kysely<Database>, tenantId: string): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('spaces', {
      id,
      key: `org-${suffix()}`,
      name: 'Space',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function addProject(
  db: Kysely<Database>,
  tenantId: string,
  spaceId: string,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('projects', {
      id,
      space_id: spaceId,
      key: `prj-${suffix()}`,
      name: 'Project',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function addBook(
  db: Kysely<Database>,
  tenantId: string,
  projectId: string,
  overrides: { isPublic?: boolean; deletedAt?: number | null } = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('books', {
      id,
      project_id: projectId,
      name: 'Book',
      position: 1024,
      is_public: overrides.isPublic ?? false,
      deleted_at: overrides.deletedAt ?? null,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function addChapter(db: Kysely<Database>, tenantId: string, bookId: string): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('chapters', {
      id,
      book_id: bookId,
      title: 'Chapter',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function addPage(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
  chapterId: string | null = null,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('pages', {
      id,
      book_id: bookId,
      chapter_id: chapterId,
      title: 'Page',
      slug: `page-${suffix()}`,
      status: 'draft',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

let userSeq = 0;

async function addUser(db: Kysely<Database>, isInstanceAdmin = false): Promise<ServiceUser> {
  const id = newId();
  userSeq += 1;
  await db
    .insertInto('users')
    .values({
      id,
      email: `user${userSeq}-${id.slice(0, 8)}@example.com`,
      name: 'Test User',
      password_hash: 'not-a-real-hash',
      is_instance_admin: isInstanceAdmin,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return { id, email: 'x@example.com', name: 'Test User', isInstanceAdmin, tenantRole: 'user' };
}

async function addGroup(tenantId: string, memberIds: readonly string[]): Promise<string> {
  const id = newId();
  const db = world.db;
  await scoped(db, tenantId)
    .insertInto('groups', {
      id,
      name: `Group ${id.slice(0, 8)}`,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  for (const memberId of memberIds) {
    await scoped(db, tenantId)
      .insertInto('group_members', {
        id: newId(),
        group_id: id,
        user_id: memberId,
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
  }
  return id;
}

async function grant(
  tenantId: string,
  object: { type: PermissionObjectType; id: string },
  principal: { type: PrincipalType; id: string },
  role: ObjectRole,
): Promise<void> {
  await scoped(world.db, tenantId)
    .insertInto('permissions', {
      id: newId(),
      object_type: object.type,
      object_id: object.id,
      principal_type: principal.type,
      principal_id: principal.id,
      role,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

async function newWorld(): Promise<World> {
  const handle = await testDb();
  const db = handle.db;
  const tenantId = await newTenant(db, 'alpha');
  const spaceId = await addOrg(db, tenantId);
  const projectId = await addProject(db, tenantId, spaceId);
  const bookId = await addBook(db, tenantId, projectId);
  const chapterId = await addChapter(db, tenantId, bookId);
  const pageId = await addPage(db, tenantId, bookId, chapterId);
  return { handle, db, tenantId, spaceId, projectId, bookId, chapterId, pageId };
}

beforeEach(async () => {
  userSeq = 0;
  world = await newWorld();
});

afterEach(async () => {
  await world.handle.destroy();
});

function ctxFor(
  user: ServiceUser | null,
  tenantId: string | null = world.tenantId,
): ServiceContext {
  return makeContext({ db: world.db, tenantId, user });
}

function idOf(type: RoleObjectType): string {
  switch (type) {
    case 'space':
      return world.spaceId;
    case 'project':
      return world.projectId;
    case 'book':
      return world.bookId;
    case 'chapter':
      return world.chapterId;
    case 'page':
      return world.pageId;
    case 'attachment':
      // The engine world has no attachment fixture; attachment inheritance is
      // covered by the attachment service tests (card 21).
      throw new Error('this fixture has no attachment');
    case 'vault':
      // The engine world has no vault fixture; vault role resolution is
      // covered by the vault service tests (card V3).
      throw new Error('this fixture has no vault');
  }
}

// ---------------------------------------------------------------- tests

describe('effectiveRole — grants per level inherit down the hierarchy', () => {
  it('has no rights without any grant', async () => {
    const user = await addUser(world.db);
    for (const type of ['space', 'project', 'book', 'chapter', 'page'] as const) {
      expect(await effectiveRole(ctxFor(user), { type, id: idOf(type) })).toBe('none');
    }
  });

  it.each([
    ['space', 'reader', 'space', 'reader'],
    ['space', 'editor', 'project', 'editor'],
    ['space', 'editor', 'book', 'editor'],
    ['space', 'admin', 'chapter', 'admin'],
    ['space', 'admin', 'page', 'admin'],
    ['project', 'editor', 'space', 'none'],
    ['project', 'editor', 'project', 'editor'],
    ['project', 'editor', 'book', 'editor'],
    ['project', 'admin', 'chapter', 'admin'],
    ['project', 'admin', 'page', 'admin'],
    ['book', 'reader', 'space', 'none'],
    ['book', 'reader', 'project', 'none'],
    ['book', 'reader', 'book', 'reader'],
    ['book', 'admin', 'chapter', 'admin'],
    ['book', 'editor', 'page', 'editor'],
  ] as const)('grant %s:%s → effective on %s is %s', async (level, granted, target, expected) => {
    const user = await addUser(world.db);
    await grant(
      world.tenantId,
      { type: level, id: idOf(level) },
      { type: 'user', id: user.id },
      granted,
    );
    expect(await effectiveRole(ctxFor(user), { type: target, id: idOf(target) })).toBe(expected);
  });
});

describe('effectiveRole — groups, restrictions and highest role per level', () => {
  it('grants through a group, and none without membership', async () => {
    const member = await addUser(world.db);
    const outsider = await addUser(world.db);
    const group = await addGroup(world.tenantId, [member.id]);
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'group', id: group },
      'editor',
    );
    expect(await effectiveRole(ctxFor(member), { type: 'page', id: world.pageId })).toBe('editor');
    expect(await effectiveRole(ctxFor(outsider), { type: 'page', id: world.pageId })).toBe('none');
  });

  it('takes the highest role among grants on the same level', async () => {
    const user = await addUser(world.db);
    const group = await addGroup(world.tenantId, [user.id]);
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'user', id: user.id },
      'reader',
    );
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'group', id: group },
      'editor',
    );
    expect(await effectiveRole(ctxFor(user), { type: 'book', id: world.bookId })).toBe('editor');
  });

  it('highest on the same level also across principals on space', async () => {
    const user = await addUser(world.db);
    const group = await addGroup(world.tenantId, [user.id]);
    await grant(
      world.tenantId,
      { type: 'space', id: world.spaceId },
      { type: 'user', id: user.id },
      'reader',
    );
    await grant(
      world.tenantId,
      { type: 'space', id: world.spaceId },
      { type: 'group', id: group },
      'admin',
    );
    expect(await effectiveRole(ctxFor(user), { type: 'book', id: world.bookId })).toBe('admin');
  });

  it('restricts with none on a more specific level, granted via group', async () => {
    const user = await addUser(world.db);
    const group = await addGroup(world.tenantId, [user.id]);
    await grant(
      world.tenantId,
      { type: 'space', id: world.spaceId },
      { type: 'user', id: user.id },
      'admin',
    );
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'group', id: group },
      'none',
    );
    expect(await effectiveRole(ctxFor(user), { type: 'chapter', id: world.chapterId })).toBe(
      'none',
    );
    // Less specific levels stay untouched by the book-level restriction.
    expect(await effectiveRole(ctxFor(user), { type: 'project', id: world.projectId })).toBe(
      'admin',
    );
  });

  it('a more specific grant extends over a none on a wider level', async () => {
    const user = await addUser(world.db);
    await grant(
      world.tenantId,
      { type: 'project', id: world.projectId },
      { type: 'user', id: user.id },
      'none',
    );
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'user', id: user.id },
      'editor',
    );
    expect(await effectiveRole(ctxFor(user), { type: 'page', id: world.pageId })).toBe('editor');
    expect(await effectiveRole(ctxFor(user), { type: 'book', id: world.bookId })).toBe('editor');
  });
});

describe('effectiveRole — admins and public books', () => {
  it('gives tenant admins admin on everything, even against a none grant', async () => {
    const admin = await addUser(world.db);
    admin.tenantRole = 'admin';
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'user', id: admin.id },
      'none',
    );
    for (const type of ['space', 'project', 'book', 'chapter', 'page'] as const) {
      expect(await effectiveRole(ctxFor(admin), { type, id: idOf(type) })).toBe('admin');
    }
  });

  it('gives instance admins no content rights by themselves', async () => {
    const instanceAdmin = await addUser(world.db, true);
    expect(await effectiveRole(ctxFor(instanceAdmin), { type: 'book', id: world.bookId })).toBe(
      'none',
    );
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'user', id: instanceAdmin.id },
      'reader',
    );
    expect(await effectiveRole(ctxFor(instanceAdmin), { type: 'book', id: world.bookId })).toBe(
      'reader',
    );
  });

  it('opens public books to the anonymous caller, book/chapter/page included', async () => {
    await world.db
      .updateTable('books')
      .set({ is_public: true })
      .where('id', '=', world.bookId)
      .execute();
    const anonymous = ctxFor(null);
    expect(await effectiveRole(anonymous, { type: 'book', id: world.bookId })).toBe('reader');
    expect(await effectiveRole(anonymous, { type: 'chapter', id: world.chapterId })).toBe('reader');
    expect(await effectiveRole(anonymous, { type: 'page', id: world.pageId })).toBe('reader');
    // The public flag is on the book only; the wider levels stay closed.
    expect(await effectiveRole(anonymous, { type: 'project', id: world.projectId })).toBe('none');
    expect(await effectiveRole(anonymous, { type: 'space', id: world.spaceId })).toBe('none');
  });

  it('keeps public readable even against a none grant, private books stay none', async () => {
    const user = await addUser(world.db);
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'user', id: user.id },
      'none',
    );
    expect(await effectiveRole(ctxFor(user), { type: 'book', id: world.bookId })).toBe('none');
    await world.db
      .updateTable('books')
      .set({ is_public: true })
      .where('id', '=', world.bookId)
      .execute();
    expect(await effectiveRole(ctxFor(user), { type: 'book', id: world.bookId })).toBe('reader');
    // Higher grants still win over the reader floor.
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'user', id: user.id },
      'editor',
    );
    expect(await effectiveRole(ctxFor(user), { type: 'page', id: world.pageId })).toBe('editor');
  });
});

describe('effectiveRole — unknown, foreign and deleted objects are not found', () => {
  it('rejects unknown ids on every object type', async () => {
    const user = await addUser(world.db);
    const ctx = ctxFor(user);
    for (const type of ['space', 'project', 'book', 'chapter', 'page'] as const) {
      await expect(effectiveRole(ctx, { type, id: 'does-not-exist' })).rejects.toBeInstanceOf(
        NotFoundError,
      );
    }
  });

  it('rejects objects of another tenant as not found, even with a grant there', async () => {
    const user = await addUser(world.db);
    const betaId = await newTenant(world.db, 'beta');
    const betaOrg = await addOrg(world.db, betaId);
    const betaProject = await addProject(world.db, betaId, betaOrg);
    const betaBook = await addBook(world.db, betaId, betaProject);
    await grant(betaId, { type: 'book', id: betaBook }, { type: 'user', id: user.id }, 'admin');
    // In the beta tenant the user really is admin…
    expect(await effectiveRole(ctxFor(user, betaId), { type: 'book', id: betaBook })).toBe('admin');
    // …but from the alpha tenant the beta content does not exist.
    await expect(
      effectiveRole(ctxFor(user), { type: 'book', id: betaBook }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('treats soft-deleted books and their children as not found', async () => {
    const user = await addUser(world.db);
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'user', id: user.id },
      'editor',
    );
    const ctx = ctxFor(user);
    await world.db
      .updateTable('books')
      .set({ deleted_at: nowMs() })
      .where('id', '=', world.bookId)
      .execute();
    await expect(effectiveRole(ctx, { type: 'book', id: world.bookId })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(
      effectiveRole(ctx, { type: 'chapter', id: world.chapterId }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(effectiveRole(ctx, { type: 'page', id: world.pageId })).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('lets the manage path (allowDeleted) still reach deleted content', async () => {
    const user = await addUser(world.db);
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'user', id: user.id },
      'editor',
    );
    await world.db
      .updateTable('books')
      .set({ deleted_at: nowMs() })
      .where('id', '=', world.bookId)
      .execute();
    const ctx = ctxFor(user);
    expect(
      await effectiveRole(ctx, { type: 'book', id: world.bookId }, { allowDeleted: true }),
    ).toBe('editor');
    expect(
      await effectiveRole(ctx, { type: 'page', id: world.pageId }, { allowDeleted: true }),
    ).toBe('editor');
  });

  it('marks whole subtrees deleted when an ancestor is deleted', async () => {
    const user = await addUser(world.db);
    await grant(
      world.tenantId,
      { type: 'space', id: world.spaceId },
      { type: 'user', id: user.id },
      'admin',
    );
    const ctx = ctxFor(user);
    await world.db
      .updateTable('spaces')
      .set({ deleted_at: nowMs() })
      .where('id', '=', world.spaceId)
      .execute();
    await expect(effectiveRole(ctx, { type: 'space', id: world.spaceId })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(
      effectiveRole(ctx, { type: 'project', id: world.projectId }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(effectiveRole(ctx, { type: 'page', id: world.pageId })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(
      await effectiveRole(ctx, { type: 'page', id: world.pageId }, { allowDeleted: true }),
    ).toBe('admin');
  });

  it('deleted chapters do not affect pages that resolve via their book', async () => {
    const user = await addUser(world.db);
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'user', id: user.id },
      'reader',
    );
    await world.db
      .updateTable('chapters')
      .set({ deleted_at: nowMs() })
      .where('id', '=', world.chapterId)
      .execute();
    const ctx = ctxFor(user);
    await expect(
      effectiveRole(ctx, { type: 'chapter', id: world.chapterId }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await effectiveRole(ctx, { type: 'page', id: world.pageId })).toBe('reader');
  });
});

describe('engineChecker — action to minimum role', () => {
  async function userWithRole(role: ObjectRole): Promise<ServiceContext> {
    const user = await addUser(world.db);
    if (role !== 'none') {
      await grant(
        world.tenantId,
        { type: 'book', id: world.bookId },
        { type: 'user', id: user.id },
        role,
      );
    }
    return ctxFor(user);
  }

  it.each([
    ['none', false, false, false, false],
    ['reader', true, true, false, false],
    ['editor', true, true, true, false],
    ['admin', true, true, true, true],
  ] as const)(
    '%s grant → read:%s comment:%s edit:%s manage:%s',
    async (role, read, comment, edit, manage) => {
      const ctx = await userWithRole(role);
      const book = { type: 'book', id: world.bookId } as const;
      expect(await engineChecker.can(ctx, 'read', book)).toBe(read);
      expect(await engineChecker.can(ctx, 'comment', book)).toBe(comment);
      expect(await engineChecker.can(ctx, 'edit', book)).toBe(edit);
      expect(await engineChecker.can(ctx, 'manage', book)).toBe(manage);
    },
  );

  it('denies object actions without an object or with an unknown object type', async () => {
    const ctx = await userWithRole('admin');
    expect(await engineChecker.can(ctx, 'read')).toBe(false);
    expect(await engineChecker.can(ctx, 'edit', { type: 'widget', id: 'x' })).toBe(false);
  });

  it('answers a deleted object as not found on read, but lets manage through', async () => {
    const admin = await addUser(world.db);
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'user', id: admin.id },
      'admin',
    );
    const ctx = ctxFor(admin);
    await world.db
      .updateTable('books')
      .set({ deleted_at: nowMs() })
      .where('id', '=', world.bookId)
      .execute();
    await expect(
      engineChecker.can(ctx, 'read', { type: 'book', id: world.bookId }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await engineChecker.can(ctx, 'manage', { type: 'book', id: world.bookId })).toBe(true);
    // Non-admins do not get manage on deleted content either.
    const reader = await addUser(world.db);
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'user', id: reader.id },
      'reader',
    );
    expect(
      await engineChecker.can(ctxFor(reader), 'manage', { type: 'book', id: world.bookId }),
    ).toBe(false);
  });

  it('keeps the basicChecker semantics for the non-object actions', async () => {
    const plain = await addUser(world.db);
    const admin = await addUser(world.db);
    admin.tenantRole = 'admin';
    const instanceAdmin = await addUser(world.db, true);
    const anonymous = ctxFor(null);
    expect(await engineChecker.can(anonymous, 'public')).toBe(true);
    expect(await engineChecker.can(anonymous, 'authenticated')).toBe(false);
    expect(await engineChecker.can(ctxFor(plain), 'authenticated')).toBe(true);
    expect(await engineChecker.can(ctxFor(plain), 'tenantAdmin')).toBe(false);
    expect(await engineChecker.can(ctxFor(admin), 'tenantAdmin')).toBe(true);
    expect(await engineChecker.can(ctxFor(plain), 'instanceAdmin')).toBe(false);
    expect(await engineChecker.can(ctxFor(instanceAdmin), 'instanceAdmin')).toBe(true);
  });
});

describe('per-request role cache', () => {
  it('memoises resolved roles on the context, not beyond it', async () => {
    const user = await addUser(world.db);
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'user', id: user.id },
      'editor',
    );
    const ctx = ctxFor(user);
    expect(await effectiveRole(ctx, { type: 'book', id: world.bookId })).toBe('editor');
    expect(ctx.roleCache?.size).toBe(1); // cache lives on the request context
    await scoped(world.db, world.tenantId).deleteFrom('permissions').execute();
    // Same context: cached value, no re-read of the (now empty) grants.
    expect(await effectiveRole(ctx, { type: 'book', id: world.bookId })).toBe('editor');
    // Fresh context: re-resolves against the current database state.
    expect(await effectiveRole(ctxFor(user), { type: 'book', id: world.bookId })).toBe('none');
  });

  it('never lets a cached manage lookup weaken the strict read path', async () => {
    const user = await addUser(world.db);
    await grant(
      world.tenantId,
      { type: 'book', id: world.bookId },
      { type: 'user', id: user.id },
      'admin',
    );
    await world.db
      .updateTable('books')
      .set({ deleted_at: nowMs() })
      .where('id', '=', world.bookId)
      .execute();
    const ctx = ctxFor(user);
    expect(await engineChecker.can(ctx, 'manage', { type: 'book', id: world.bookId })).toBe(true);
    await expect(
      engineChecker.can(ctx, 'read', { type: 'book', id: world.bookId }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('listReadableBookIds', () => {
  interface Books {
    worldBook: string;
    direct: string;
    project2: string;
    viaGroupProject: string;
    publicBook: string;
    noGrant: string;
    deleted: string;
  }

  async function seedBooks(): Promise<Books> {
    const db = world.db;
    const project2 = await addProject(db, world.tenantId, world.spaceId);
    const project3 = await addProject(db, world.tenantId, world.spaceId);
    return {
      worldBook: world.bookId,
      direct: await addBook(db, world.tenantId, world.projectId),
      project2,
      viaGroupProject: await addBook(db, world.tenantId, project2),
      publicBook: await addBook(db, world.tenantId, world.projectId, { isPublic: true }),
      noGrant: await addBook(db, world.tenantId, project3),
      deleted: await addBook(db, world.tenantId, world.projectId, { deletedAt: nowMs() }),
    };
  }

  function sorted(...ids: string[]): string[] {
    return [...ids].sort();
  }

  it('lists direct, inherited, group and public books; excludes ungranted and deleted', async () => {
    const books = await seedBooks();
    const user = await addUser(world.db);
    const group = await addGroup(world.tenantId, [user.id]);
    await grant(
      world.tenantId,
      { type: 'book', id: books.direct },
      { type: 'user', id: user.id },
      'reader',
    );
    await grant(
      world.tenantId,
      { type: 'project', id: books.project2 },
      { type: 'group', id: group },
      'editor',
    );
    const result = await listReadableBookIds(ctxFor(user));
    expect(result).toEqual(sorted(books.direct, books.viaGroupProject, books.publicBook));
    expect(result).not.toContain(books.worldBook);
    expect(result).not.toContain(books.noGrant);
    expect(result).not.toContain(books.deleted);
  });

  it('honours none restrictions per book', async () => {
    const books = await seedBooks();
    const user = await addUser(world.db);
    await grant(
      world.tenantId,
      { type: 'space', id: world.spaceId },
      { type: 'user', id: user.id },
      'editor',
    );
    await grant(
      world.tenantId,
      { type: 'book', id: books.viaGroupProject },
      { type: 'user', id: user.id },
      'none',
    );
    const result = await listReadableBookIds(ctxFor(user));
    expect(result).toEqual(sorted(books.worldBook, books.direct, books.publicBook, books.noGrant));
    expect(result).not.toContain(books.viaGroupProject);
  });

  it('gives anonymous callers only public books', async () => {
    const books = await seedBooks();
    expect(await listReadableBookIds(ctxFor(null))).toEqual(sorted(books.publicBook));
  });

  it('gives tenant admins every live book', async () => {
    const books = await seedBooks();
    const admin = await addUser(world.db);
    admin.tenantRole = 'admin';
    const result = await listReadableBookIds(ctxFor(admin));
    expect(result).toEqual(
      sorted(books.worldBook, books.direct, books.viaGroupProject, books.publicBook, books.noGrant),
    );
    expect(result).not.toContain(books.deleted);
  });

  it('hides books under a soft-deleted project', async () => {
    const books = await seedBooks();
    const user = await addUser(world.db);
    await grant(
      world.tenantId,
      { type: 'space', id: world.spaceId },
      { type: 'user', id: user.id },
      'reader',
    );
    const before = await listReadableBookIds(ctxFor(user));
    expect(before).toContain(books.viaGroupProject);
    await world.db
      .updateTable('projects')
      .set({ deleted_at: nowMs() })
      .where('id', '=', books.project2)
      .execute();
    const after = await listReadableBookIds(ctxFor(user));
    expect(after).not.toContain(books.viaGroupProject);
    expect(after).toEqual(sorted(books.worldBook, books.direct, books.publicBook, books.noGrant));
  });

  it('returns nothing without a tenant context', async () => {
    await seedBooks();
    const user = await addUser(world.db);
    expect(await listReadableBookIds(ctxFor(user, null))).toEqual([]);
  });
});
