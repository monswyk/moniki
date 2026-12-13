import { z } from 'zod';
import type { Kysely } from 'kysely';
import { scoped } from '../../db/repositories/scoped.js';
import type { Database } from '../../db/schema.js';
import { newId } from '../../db/util.js';
import { defineService } from '../define.js';
import { NotFoundError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/organizations.js';
import { nextPosition } from '../hierarchy/position.js';

/**
 * Chapter services (docs/spec/03, Hierarchy; card 13). Chapters sit inside a
 * book and inherit its permissions — they have no own grants, so the
 * permission objects are the book (`edit`/`read`) or, for `get`/`update`,
 * the chapter target the engine resolves through its book.
 *
 * - `create` is gated by `edit` on the book (spec 03: editor and above);
 *   unknown, foreign, soft-deleted or deleted-ancestor books already answer
 *   404 inside the engine, because `edit` has no allowDeleted pass.
 * - `list` needs `read` on the book and returns the live chapters by
 *   position; readers see them, editors and admins implicitly too.
 * - `get`/`update` address the chapter by id (`read`/`edit` on the chapter
 *   target); a chapter under a soft-deleted book is invisible exactly like
 *   the book itself.
 * - Move/reorder/delete arrive in card 14b; page placement is card 16.
 */

const ID_MAX = 64;
const TITLE_MAX = 200; // chapters.title is varchar(200)
const DESCRIPTION_MAX = 2000; // `text` column; cap keeps payloads sane

const titleSchema = z.string().trim().min(1).max(TITLE_MAX);
const descriptionSchema = z.string().trim().min(1).max(DESCRIPTION_MAX);
const idSchema = z.string().min(1).max(ID_MAX);

/** A chapter as the API and the MCP tools see it. */
const chapterSchema = z.object({
  id: z.string(),
  bookId: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  position: z.number().int(),
});

type ChapterRow = z.infer<typeof chapterSchema>;

function toChapter(row: {
  id: string;
  book_id: string;
  title: string;
  description: string | null;
  position: number;
}): ChapterRow {
  return {
    id: row.id,
    bookId: row.book_id,
    title: row.title,
    description: row.description,
    position: row.position,
  };
}

/** The live chapter row, or undefined for foreign/unknown/deleted ids. */
async function liveChapterRow(
  db: Kysely<Database>,
  tenantId: string,
  id: string,
): Promise<ChapterRow | undefined> {
  const row = await scoped(db, tenantId)
    .selectFrom('chapters')
    .select(['id', 'book_id', 'title', 'description', 'position'])
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return row === undefined ? undefined : toChapter(row);
}

export const chaptersCreateService = defineService({
  name: 'chapters.create',
  description:
    'Creates a chapter inside a book. Requires edit on the book (editors and admins, not readers).',
  input: z.object({
    bookId: idSchema,
    title: titleSchema,
    description: descriptionSchema.optional(),
  }),
  output: chapterSchema,
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'book', id: input.bookId }),
  },
  http: { method: 'POST', path: '/api/books/:bookId/chapters' },
  mcp: { tool: 'create_chapter' },
  handler: async (ctx, { bookId, title, description }) => {
    const { tenantId } = requireTenantContext(ctx, 'Chapter administration');
    // The engine already 404s unknown/foreign/deleted books for `edit`
    // (no allowDeleted pass); the live book cannot disappear between check
    // and insert outside a race, and FKs protect the row either way.
    const chapterSiblings = await scoped(ctx.db, tenantId)
      .selectFrom('chapters')
      .select('position')
      .where('book_id', '=', bookId)
      .where('deleted_at', 'is', null)
      .execute();
    // Mirror of pages.create's book placement: book-top pages interleave
    // with chapters on one position grid (spec 02), so appending a chapter
    // must clear the live top-level page positions too, never tie with them.
    const bookTopPages = await scoped(ctx.db, tenantId)
      .selectFrom('pages')
      .select('position')
      .where('book_id', '=', bookId)
      .where('chapter_id', 'is', null)
      .where('parent_page_id', 'is', null)
      .where('deleted_at', 'is', null)
      .execute();
    const position = nextPosition([
      ...chapterSiblings.map((row) => row.position),
      ...bookTopPages.map((row) => row.position),
    ]);
    const id = newId();
    const now = ctx.now().getTime();
    const createdBy = ctx.user!.id;
    await scoped(ctx.db, tenantId)
      .insertInto('chapters', {
        id,
        book_id: bookId,
        title,
        description: description ?? null,
        position,
        created_at: now,
        updated_at: now,
        created_by: createdBy,
        updated_by: createdBy,
      })
      .execute();
    return { id, bookId, title, description: description ?? null, position };
  },
});

export const chaptersListService = defineService({
  name: 'chapters.list',
  description:
    'Lists the chapters of a book, ordered by their sibling position. Requires read on the book.',
  input: z.object({ bookId: idSchema }),
  output: z.object({ chapters: z.array(chapterSchema) }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'book', id: input.bookId }),
  },
  http: { method: 'GET', path: '/api/books/:bookId/chapters' },
  mcp: { tool: 'list_chapters' },
  handler: async (ctx, { bookId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Listing chapters');
    // `read` on the book answered through the engine, so the book exists and
    // its whole chain is live; deleted chapters stay invisible here.
    const rows = await scoped(ctx.db, tenantId)
      .selectFrom('chapters')
      .select(['id', 'book_id', 'title', 'description', 'position'])
      .where('deleted_at', 'is', null)
      .where('book_id', '=', bookId)
      .orderBy('position')
      .orderBy('id')
      .execute();
    return { chapters: rows.map(toChapter) };
  },
});

export const chaptersGetService = defineService({
  name: 'chapters.get',
  description: 'Reads one chapter. Requires read on its book.',
  input: z.object({ id: idSchema }),
  output: chapterSchema,
  // The engine resolves chapters through their book (spec 03: chapters have
  // no own grants) and 404s deleted chapters or books.
  permission: {
    action: 'read',
    object: (input) => ({ type: 'chapter', id: input.id }),
  },
  http: { method: 'GET', path: '/api/chapters/:id' },
  mcp: { tool: 'get_chapter' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Reading chapters');
    const chapter = await liveChapterRow(ctx.db, tenantId, id);
    if (chapter === undefined) {
      throw new NotFoundError();
    }
    return chapter;
  },
});

export const chaptersUpdateService = defineService({
  name: 'chapters.update',
  description: 'Updates the title and/or description of a chapter. Requires edit on its book.',
  input: z
    .object({
      id: idSchema,
      title: titleSchema.optional(),
      // Explicit null clears the description.
      description: descriptionSchema.nullable().optional(),
    })
    .refine((input) => input.title !== undefined || input.description !== undefined, {
      message: 'Provide at least one of title or description',
    }),
  output: chapterSchema,
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'chapter', id: input.id }),
  },
  http: { method: 'PATCH', path: '/api/chapters/:id' },
  mcp: { tool: 'update_chapter' },
  handler: async (ctx, { id, title, description }) => {
    const { tenantId } = requireTenantContext(ctx, 'Updating chapters');
    // `edit` has no allowDeleted pass, so the engine already 404s deleted
    // chapters; the live-row guard keeps the response honest regardless.
    const chapter = await liveChapterRow(ctx.db, tenantId, id);
    if (chapter === undefined) {
      throw new NotFoundError();
    }
    const patch: {
      title?: string;
      description?: string | null;
      updated_at: number;
      updated_by: string;
    } = { updated_at: ctx.now().getTime(), updated_by: ctx.user!.id };
    if (title !== undefined) {
      patch.title = title;
    }
    if (description !== undefined) {
      patch.description = description;
    }
    await scoped(ctx.db, tenantId)
      .updateTable('chapters')
      .set(patch)
      .where('id', '=', id)
      .execute();
    return {
      ...chapter,
      title: title ?? chapter.title,
      description: description === undefined ? chapter.description : description,
    };
  },
});

/** Chapter services registered with every instance. */
export const chapterServices = [
  chaptersCreateService,
  chaptersListService,
  chaptersGetService,
  chaptersUpdateService,
];
