import { z } from 'zod';
import type { Kysely } from 'kysely';
import { scoped } from '../../db/repositories/scoped.js';
import type { Database } from '../../db/schema.js';
import { newId } from '../../db/util.js';
import { effectiveRole, listReadableBookIds } from '../../permissions/engine.js';
import { defineService, type ServiceContext } from '../define.js';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/organizations.js';
import { nextPosition } from '../hierarchy/position.js';

/**
 * Book services (docs/spec/03, Hierarchy; card 13). Books are the content
 * containers between project and chapter: Project > Book > Chapter > Page.
 * The four services mirror `projects.*` (card 12): same soft-delete
 * invisibility, same audit stamps, same `nextPosition` sibling grid.
 *
 * - `create` is gated by `manage` on the parent project; the handler then
 *   rejects a soft-deleted project with 404 — the engine deliberately lets
 *   `manage` through on deleted rows for the future restore services.
 * - `list` filters per row with the engine's `listReadableBookIds`: only
 *   books the caller can read (own-or-inherited grant, tenant admin, or
 *   public) appear, ordered by position.
 * - `get` is the one service without a pipeline permission object: spec 03
 *   makes `is_public` books readable without a user, but the pipeline
 *   rejects every anonymous caller before a non-`public` action reaches the
 *   engine. So the definition declares `public` and the handler enforces the
 *   read role itself through `effectiveRole`, which answers 404 for
 *   unknown/foreign/deleted chains and floors public books to `reader` even
 *   without a user (spec 03). Without a user and without access the answer
 *   is 401, with a user it is 403.
 * - `update` is gated by `manage` on the book. `cover_attachment_id` has no
 *   foreign key by design (schema note); clearing/validating it against
 *   attachment rows belongs to the attachment card.
 * - Books have no `key` — names may repeat; move/reorder/delete arrive in
 *   card 14b.
 */

const ID_MAX = 64;
const NAME_MAX = 200; // books.name is varchar(200)
const DESCRIPTION_MAX = 2000; // `text` column; cap keeps payloads sane

const nameSchema = z.string().trim().min(1).max(NAME_MAX);
const descriptionSchema = z.string().trim().min(1).max(DESCRIPTION_MAX);
const idSchema = z.string().min(1).max(ID_MAX);

/** A book as the API and the MCP tools see it. */
const bookSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  coverAttachmentId: z.string().nullable(),
  isPublic: z.boolean(),
  position: z.number().int(),
});

const objectRoleSchema = z.enum(['admin', 'editor', 'reader', 'none']);

type BookRow = z.infer<typeof bookSchema>;

function toBook(row: {
  id: string;
  project_id: string;
  name: string;
  description: string | null;
  cover_attachment_id: string | null;
  is_public: boolean;
  position: number;
}): BookRow {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    coverAttachmentId: row.cover_attachment_id,
    isPublic: Boolean(row.is_public),
    position: row.position,
  };
}

/** The live book row, or undefined for foreign/unknown/deleted ids. */
async function liveBookRow(
  db: Kysely<Database>,
  tenantId: string,
  id: string,
): Promise<BookRow | undefined> {
  const row = await scoped(db, tenantId)
    .selectFrom('books')
    .select([
      'id',
      'project_id',
      'name',
      'description',
      'cover_attachment_id',
      'is_public',
      'position',
    ])
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return row === undefined ? undefined : toBook(row);
}

/** Unknown, foreign or soft-deleted projects answer 404 on all book routes
 * under this path prefix (card 12 pattern). */
async function requireLiveProject(
  db: Kysely<Database>,
  tenantId: string,
  projectId: string,
): Promise<void> {
  const found = await scoped(db, tenantId)
    .selectFrom('projects')
    .select('id')
    .where('id', '=', projectId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (found === undefined) {
    throw new NotFoundError();
  }
}

/** Tenant boundary for the anonymous-capable `books.get`: unlike the other
 * services it may run without a user, so only the tenant is required here. */
function tenantForRead(ctx: ServiceContext): { tenantId: string } {
  if (ctx.tenantId === null) {
    if (ctx.user === null) {
      // Without a session or token the request carries no tenant context;
      // public browsing over HTTP arrives with the /t/<key> web routes.
      throw new UnauthorizedError();
    }
    throw new ForbiddenError('Reading books requires a selected tenant.');
  }
  return { tenantId: ctx.tenantId };
}

export const booksCreateService = defineService({
  name: 'books.create',
  description:
    'Creates a book inside a project. Requires manage on the project. Books are private until isPublic is set.',
  input: z.object({
    projectId: idSchema,
    name: nameSchema,
    description: descriptionSchema.optional(),
    isPublic: z.boolean().optional(),
  }),
  output: bookSchema,
  permission: {
    action: 'manage',
    object: (input) => ({ type: 'project', id: input.projectId }),
  },
  http: { method: 'POST', path: '/api/projects/:projectId/books' },
  mcp: { tool: 'create_book' },
  handler: async (ctx, { projectId, name, description, isPublic }) => {
    const { tenantId } = requireTenantContext(ctx, 'Book administration');
    // `manage` allowDeleted semantics make soft-deleted projects pass the
    // checker, so the handler enforces visibility here.
    await requireLiveProject(ctx.db, tenantId, projectId);
    const siblings = await scoped(ctx.db, tenantId)
      .selectFrom('books')
      .select('position')
      .where('project_id', '=', projectId)
      .where('deleted_at', 'is', null)
      .execute();
    const position = nextPosition(siblings.map((row) => row.position));
    const id = newId();
    const now = ctx.now().getTime();
    const createdBy = ctx.user!.id;
    const isPublicValue = isPublic ?? false;
    await scoped(ctx.db, tenantId)
      .insertInto('books', {
        id,
        project_id: projectId,
        name,
        description: description ?? null,
        cover_attachment_id: null,
        is_public: isPublicValue,
        position,
        created_at: now,
        updated_at: now,
        created_by: createdBy,
        updated_by: createdBy,
      })
      .execute();
    return {
      id,
      projectId,
      name,
      description: description ?? null,
      coverAttachmentId: null,
      isPublic: isPublicValue,
      position,
    };
  },
});

export const booksListService = defineService({
  name: 'books.list',
  description:
    'Lists the books of a project that the caller can read (grants, tenant admin, or public), ordered by their sibling position.',
  input: z.object({ projectId: idSchema }),
  output: z.object({ books: z.array(bookSchema) }),
  // Per-row visibility filter through `listReadableBookIds`, same model as
  // `projects.list`; the project itself needs no grant to be listed in.
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/projects/:projectId/books' },
  mcp: { tool: 'list_books' },
  handler: async (ctx, { projectId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Listing books');
    // A foreign or unknown project answers 404 like the other services of
    // this path prefix; a soft-deleted one is invisible as well.
    await requireLiveProject(ctx.db, tenantId, projectId);
    const readableBookIds = new Set(await listReadableBookIds(ctx));
    if (readableBookIds.size === 0) {
      return { books: [] };
    }
    const rows = await scoped(ctx.db, tenantId)
      .selectFrom('books')
      .select([
        'id',
        'project_id',
        'name',
        'description',
        'cover_attachment_id',
        'is_public',
        'position',
      ])
      .where('deleted_at', 'is', null)
      .where('project_id', '=', projectId)
      .where('id', 'in', [...readableBookIds])
      .orderBy('position')
      .orderBy('id')
      .execute();
    return { books: rows.map(toBook) };
  },
});

export const booksGetService = defineService({
  name: 'books.get',
  description:
    "Reads one book with the caller's effective role and the counts of its live chapters and pages. Public books are readable without a user.",
  input: z.object({ id: idSchema }),
  output: bookSchema.extend({
    role: objectRoleSchema,
    chapterCount: z.number().int(),
    pageCount: z.number().int(),
  }),
  // Anonymous access to public books (spec 03) requires passing the pipeline
  // without a user; the handler enforces the read role via `effectiveRole`.
  permission: { action: 'public' },
  http: { method: 'GET', path: '/api/books/:id' },
  mcp: { tool: 'get_book' },
  handler: async (ctx, { id }) => {
    const { tenantId } = tenantForRead(ctx);
    // The engine answers 404 for unknown, foreign, deleted or
    // deleted-ancestor books and floors public books to `reader` even
    // without a user; `role` is its fresh resolution for this request.
    const role = await effectiveRole(ctx, { type: 'book', id });
    if (role === 'none') {
      throw ctx.user === null ? new UnauthorizedError() : new ForbiddenError();
    }
    const book = await liveBookRow(ctx.db, tenantId, id);
    if (book === undefined) {
      throw new NotFoundError();
    }
    const db = scoped(ctx.db, tenantId);
    const [chapters, pages] = await Promise.all([
      db
        .selectFrom('chapters')
        .select((eb) => eb.fn.countAll().as('count'))
        .where('book_id', '=', id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst(),
      db
        .selectFrom('pages')
        .select((eb) => eb.fn.countAll().as('count'))
        .where('book_id', '=', id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst(),
    ]);
    return {
      ...book,
      role,
      chapterCount: Number(chapters?.count ?? 0),
      pageCount: Number(pages?.count ?? 0),
    };
  },
});

export const booksUpdateService = defineService({
  name: 'books.update',
  description:
    'Updates name, description, public flag and/or cover attachment of a book. Requires manage on the book.',
  input: z
    .object({
      id: idSchema,
      name: nameSchema.optional(),
      // Explicit null clears description/cover.
      description: descriptionSchema.nullable().optional(),
      isPublic: z.boolean().optional(),
      coverAttachmentId: idSchema.nullable().optional(),
    })
    .refine(
      (input) =>
        input.name !== undefined ||
        input.description !== undefined ||
        input.isPublic !== undefined ||
        input.coverAttachmentId !== undefined,
      { message: 'Provide at least one of name, description, isPublic or coverAttachmentId' },
    ),
  output: bookSchema,
  permission: {
    action: 'manage',
    object: (input) => ({ type: 'book', id: input.id }),
  },
  http: { method: 'PATCH', path: '/api/books/:id' },
  mcp: { tool: 'update_book' },
  handler: async (ctx, { id, name, description, isPublic, coverAttachmentId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Updating books');
    // Deleted rows pass the engine's `manage` (allowDeleted) but are
    // invisible to this service.
    const book = await liveBookRow(ctx.db, tenantId, id);
    if (book === undefined) {
      throw new NotFoundError();
    }
    const patch: {
      name?: string;
      description?: string | null;
      is_public?: boolean;
      cover_attachment_id?: string | null;
      updated_at: number;
      updated_by: string;
    } = { updated_at: ctx.now().getTime(), updated_by: ctx.user!.id };
    if (name !== undefined) {
      patch.name = name;
    }
    if (description !== undefined) {
      patch.description = description;
    }
    if (isPublic !== undefined) {
      patch.is_public = isPublic;
    }
    if (coverAttachmentId !== undefined) {
      patch.cover_attachment_id = coverAttachmentId;
    }
    await scoped(ctx.db, tenantId).updateTable('books').set(patch).where('id', '=', id).execute();
    return {
      ...book,
      name: name ?? book.name,
      description: description === undefined ? book.description : description,
      isPublic: isPublic ?? book.isPublic,
      coverAttachmentId:
        coverAttachmentId === undefined ? book.coverAttachmentId : coverAttachmentId,
    };
  },
});

/** Book services registered with every instance. */
export const bookServices = [
  booksCreateService,
  booksListService,
  booksGetService,
  booksUpdateService,
];
