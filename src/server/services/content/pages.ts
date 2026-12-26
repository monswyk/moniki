import { z } from 'zod';
import type { Kysely } from 'kysely';
import type { JSONContent } from '@tiptap/core';
import { emptyDoc, validateDoc } from '../../../shared/editor/schema.js';
import { ensureBlockIdsJson } from '../../../shared/editor/blockId.js';
import { markdownToDoc } from '../../../shared/markdown/index.js';
import { titleSchema } from '../../../shared/hierarchy/createFields.js';
import { scoped } from '../../db/repositories/scoped.js';
import type { Database } from '../../db/schema.js';
import { newId } from '../../db/util.js';
import { effectiveRole } from '../../permissions/engine.js';
import { getLiveJson, replaceContent, stampPageStatus } from '../../collab/live.js';
import { normaliseBpmnDoc } from '../diagrams/bpmn.js';
import { defineService } from '../define.js';
import type { ServiceContext } from '../define.js';
import { NotFoundError, ValidationError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/organizations.js';
import { nextPosition } from '../hierarchy/position.js';

/**
 * Page structure services (docs/spec/02 Placement rules, docs/spec/04
 * "Publish and versions"; cards 14 and 20). A page is created as a `draft`
 * at version 0 with its content stored as text, and read back with its
 * breadcrumb. `pages.publish` (card 20) writes `content_json`, bumps
 * `version` and inserts `page_versions` (spec 04), and readers only ever
 * see published pages (spec 04), which `pages.get` enforces with 404 so
 * drafts stay editor-only. The version history endpoints arrive in a
 * later card.
 *
 * Placement (spec 02): exactly one of `bookId` (top level in a book),
 * `chapterId` (chapter top level) or `parentPageId` (sub-page) — other
 * combinations are 400. The book/chapter columns are derived from the
 * placement: a chapter contributes its book, a parent page contributes its
 * book and its chapter (a sub-page's `chapter_id` equals the parent's). The
 * permission object is derived the same way: the engine resolves chapter
 * and page targets through their book (spec 03: pages have no own grants),
 * so `edit` is always enforced on the book and unknown, foreign or
 * soft-deleted placement targets answer 404 before any insert.
 *
 * Card 12/13 patterns reused: `requireTenantContext`, `nextPosition` over
 * the live siblings of the same placement, live-row honesty guards, audit
 * stamps, soft-deleted rows and deleted-ancestor chains invisible
 * everywhere.
 */

const ID_MAX = 64;
const SLUG_MAX = 80; // card 14: slugs are capped at 80 characters

// titleSchema comes from the shared module the web create dialogs validate
// with (card F1).
const idSchema = z.string().min(1).max(ID_MAX);

/** What a brand-new draft page carries as published content when the caller
 * supplies none (spec 04: readers see `content_json`; the editor card will
 * replace it through the first publish). */
const EMPTY_CONTENT_DOC = JSON.stringify(emptyDoc());

/**
 * URL slug from a title (card 14): lower-case, only `a-z0-9-`, max 80
 * characters. German umlauts and `ss` are transliterated the way German
 * readers expect (ae/oe/ue/ss); everything else loses accents through NFD
 * decomposition; every other run of characters collapses into one hyphen;
 * leading/trailing hyphens go. A title without any sluggable character
 * falls back to `page` — slugs carry no uniqueness constraint, so a
 * constant fallback cannot collide with a DB rule.
 */
export function slugify(title: string): string {
  const transliterated = title
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFD')
    .replace(/\p{M}/gu, '');
  const cleaned = transliterated
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
  return cleaned === '' ? 'page' : cleaned;
}

/** A page's structural row as the API and the MCP tools see it. */
const pageSchema = z.object({
  id: z.string(),
  bookId: z.string(),
  chapterId: z.string().nullable(),
  parentPageId: z.string().nullable(),
  title: z.string(),
  slug: z.string(),
  status: z.enum(['draft', 'published']),
  version: z.number().int(),
  position: z.number().int(),
});

const objectRoleSchema = z.enum(['admin', 'editor', 'reader', 'none']);

/** One breadcrumb step: id plus title, uniform across the levels. */
const crumbSchema = z.object({ id: z.string(), title: z.string() });

const breadcrumbSchema = z.object({
  organization: crumbSchema,
  project: crumbSchema,
  book: crumbSchema,
  chapter: crumbSchema.nullable(),
  /** Ancestor pages root-most first (immediate parent last). */
  parents: z.array(crumbSchema),
});

type PageRowBase = z.infer<typeof pageSchema>;
/** Exported for the shared live-write helper (card D4). */
export type PageRow = PageRowBase;

function toPage(row: {
  id: string;
  book_id: string;
  chapter_id: string | null;
  parent_page_id: string | null;
  title: string;
  slug: string;
  status: string;
  version: number;
  position: number;
}): PageRow {
  return {
    id: row.id,
    bookId: row.book_id,
    chapterId: row.chapter_id,
    parentPageId: row.parent_page_id,
    title: row.title,
    slug: row.slug,
    status: row.status === 'published' ? 'published' : 'draft',
    version: Number(row.version),
    position: Number(row.position),
  };
}

/** The live page row, or undefined for foreign/unknown/deleted ids.
 * Exported for the version services (card 28) which share this lookup. */
export async function livePageRow(
  db: Kysely<Database>,
  tenantId: string,
  id: string,
): Promise<PageRow | undefined> {
  const row = await scoped(db, tenantId)
    .selectFrom('pages')
    .select([
      'id',
      'book_id',
      'chapter_id',
      'parent_page_id',
      'title',
      'slug',
      'status',
      'version',
      'position',
    ])
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return row === undefined ? undefined : toPage(row);
}

/** The live chapter row (placement/breadcrumb columns only), or undefined
 * for foreign/unknown/deleted ids. */
async function liveChapterRow(
  db: Kysely<Database>,
  tenantId: string,
  id: string,
): Promise<{ id: string; bookId: string; title: string } | undefined> {
  const row = await scoped(db, tenantId)
    .selectFrom('chapters')
    .select(['id', 'book_id', 'title'])
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return row === undefined ? undefined : { id: row.id, bookId: row.book_id, title: row.title };
}

export const pagesCreateService = defineService({
  name: 'pages.create',
  description:
    'Creates a page as a draft at version 0: pass exactly one of bookId (top level in the book), chapterId (chapter top level) or parentPageId (sub-page, inheriting its chapter). Requires edit on the book.',
  input: z
    .object({
      bookId: idSchema.optional(),
      chapterId: idSchema.optional(),
      parentPageId: idSchema.optional(),
      title: titleSchema,
      // Card 19: content given here is validated against the shared editor
      // schema (`validateDoc`) before it is stored — invalid documents
      // answer 400 and never reach a row.
      contentJson: z.unknown().optional(),
      // Card D4: Markdown is the alternative content channel — exactly one
      // of the two at most; it runs through the same converter as
      // export/import and MCP reads (docs/spec/08).
      markdown: z.string().optional(),
    })
    .refine(
      (input) =>
        [input.bookId, input.chapterId, input.parentPageId].filter((v) => v !== undefined)
          .length === 1,
      { message: 'Provide exactly one of bookId, chapterId or parentPageId' },
    )
    .refine(
      (input) =>
        !(
          input.contentJson !== undefined &&
          input.contentJson !== null &&
          input.markdown !== undefined
        ),
      { message: 'Provide at most one of contentJson or markdown' },
    ),
  output: pageSchema,
  // The engine resolves chapter/page targets through their book, so this
  // always enforces `edit` on the book the page lands in — and 404s
  // unknown, foreign or soft-deleted placement targets.
  permission: {
    action: 'edit',
    object: (input) =>
      input.bookId !== undefined
        ? { type: 'book', id: input.bookId }
        : input.chapterId !== undefined
          ? { type: 'chapter', id: input.chapterId }
          : // The input refine guarantees exactly one placement field, so
            // the parent id is present whenever this branch runs.
            { type: 'page', id: input.parentPageId! },
  },
  http: { method: 'POST', path: '/api/pages' },
  mcp: { tool: 'create_page' },
  handler: async (ctx, input) => {
    const { tenantId } = requireTenantContext(ctx, 'Page administration');
    // Card 19: content must parse against the shared editor schema before
    // anything is written (docs/spec/04 "Editor schema"). Checked first so
    // an invalid document cannot hide behind an unrelated placement error.
    // Card D4: Markdown content is converted first — a conversion failure is
    // a validation error too, and never reaches a row.
    let content: unknown;
    if (input.markdown !== undefined) {
      try {
        // Card D4: Markdown arrives without block ids; the editor would
        // assign them at first open anyway, and the MCP tools promise
        // heading candidates with their blockId — so they exist from the
        // first byte of content on. The contentJson channel stays stored
        // byte-for-byte (card 19).
        content = ensureBlockIdsJson(markdownToDoc(input.markdown) as JSONContent);
      } catch (error) {
        throw new ValidationError([
          {
            path: 'markdown',
            message: error instanceof Error ? error.message : String(error),
          },
        ]);
      }
    } else if (input.contentJson !== undefined && input.contentJson !== null) {
      content = input.contentJson;
    }
    if (content !== undefined) {
      try {
        validateDoc(content);
      } catch (error) {
        throw new ValidationError([
          {
            path: 'contentJson',
            message: error instanceof Error ? error.message : String(error),
          },
        ]);
      }
      // Card D5 (docs/spec/12): validate every BPMN block and add missing
      // coordinates before the first row is touched — an invalid diagram
      // answers `invalid_diagram` (400) and nothing is stored.
      content = await normaliseBpmnDoc(content);
    }
    const db = scoped(ctx.db, tenantId);
    // Resolve the placement. The engine already accepted `edit` on the book
    // behind the given target, so the target exists with a fully live
    // chain; the live-row reads are the card 13 honesty guard, not the
    // security boundary.
    let bookId: string;
    let chapterId: string | null;
    let parentPageId: string | null;
    if (input.parentPageId !== undefined) {
      const parent = await livePageRow(ctx.db, tenantId, input.parentPageId);
      if (parent === undefined) {
        throw new NotFoundError();
      }
      bookId = parent.bookId;
      // Spec 02: a sub-page's chapter equals the parent's.
      chapterId = parent.chapterId;
      parentPageId = parent.id;
    } else if (input.chapterId !== undefined) {
      const chapter = await liveChapterRow(ctx.db, tenantId, input.chapterId);
      if (chapter === undefined) {
        throw new NotFoundError();
      }
      bookId = chapter.bookId;
      chapterId = chapter.id;
      parentPageId = null;
    } else {
      // Exactly one placement field survives the refine, so this branch
      // only ever runs with an explicit book id.
      bookId = input.bookId!;
      chapterId = null;
      parentPageId = null;
    }
    // Siblings are the live pages of the same placement: children of the
    // same parent, the top level of the same chapter, or the top level of
    // the book (neither chapter nor parent). Book-top pages share their
    // position grid with the book's live chapters (spec 02: chapters and
    // top-level pages interleave by position), so on the book level the
    // chapter positions join the sibling set — an append must never tie
    // with a chapter (card 14b's positionBetween throws on ties).
    let siblingRows = db.selectFrom('pages').select('position').where('deleted_at', 'is', null);
    if (parentPageId !== null) {
      siblingRows = siblingRows.where('parent_page_id', '=', parentPageId);
    } else if (chapterId !== null) {
      siblingRows = siblingRows
        .where('book_id', '=', bookId)
        .where('chapter_id', '=', chapterId)
        .where('parent_page_id', 'is', null);
    } else {
      siblingRows = siblingRows
        .where('book_id', '=', bookId)
        .where('chapter_id', 'is', null)
        .where('parent_page_id', 'is', null);
    }
    const siblingPositions = (await siblingRows.execute()).map((row) => row.position);
    if (chapterId === null && parentPageId === null) {
      const chapterRows = await db
        .selectFrom('chapters')
        .select('position')
        .where('book_id', '=', bookId)
        .where('deleted_at', 'is', null)
        .execute();
      siblingPositions.push(...chapterRows.map((row) => row.position));
    }
    const position = nextPosition(siblingPositions);
    const slug = slugify(input.title);
    const id = newId();
    const now = ctx.now().getTime();
    const createdBy = ctx.user!.id;
    // An explicit null counts as "not given" (z.unknown() lets it through),
    // so the stored text is never the literal `null`.
    const contentJson = content === undefined ? EMPTY_CONTENT_DOC : JSON.stringify(content);
    await db
      .insertInto('pages', {
        id,
        book_id: bookId,
        chapter_id: chapterId,
        parent_page_id: parentPageId,
        title: input.title,
        slug,
        content_json: contentJson,
        version: 0,
        status: 'draft',
        position,
        created_at: now,
        updated_at: now,
        created_by: createdBy,
        updated_by: createdBy,
      })
      .execute();
    return {
      id,
      bookId,
      chapterId,
      parentPageId,
      title: input.title,
      slug,
      status: 'draft' as const,
      version: 0,
      position,
    };
  },
});

/**
 * Canonical JSON for the U1 published/live equality check: object keys are
 * sorted recursively and `undefined` members dropped, so documents built
 * through different paths (Yjs decode vs. client-supplied JSON) compare
 * without serialisation or property order deciding. Arrays keep their order
 * — they ARE the document structure.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * True when the live working state — in-memory document, else stored collab
 * state, else the published content itself (the `getLiveJson` cascade) —
 * equals the published `content_json` (card U1). Anything undecidable (a
 * corrupt stored ydoc, unparseable published content) counts as different:
 * "Unpublish" is only earned when equality provably holds.
 */
async function liveEqualsPublished(
  tenantId: string,
  pageId: string,
  publishedContentJson: string,
  db: Kysely<Database>,
): Promise<boolean> {
  try {
    const live = await getLiveJson(tenantId, pageId, db);
    if (live === null) {
      return false;
    }
    return canonicalJson(live) === canonicalJson(JSON.parse(publishedContentJson));
  } catch {
    return false;
  }
}

/**
 * True while the live working state is newer than the last publish (card 24
 * and U1, docs/spec/04 "Publish and versions"; exported for the MCP write
 * helper of card D4, whose publish rule reads exactly this state). The last
 * publish time comes from the newest `page_versions` row — every publish
 * inserts one, while `pages.updated_at` also moves on renames; a page
 * without versions (draft) counts any stored collab state as unpublished.
 * For PUBLISHED pages the timestamp signal only decides after the content
 * comparison (U1): writes with equal content (debounced store right after a
 * publish, a status stamp) move timestamps, and undecidable states count as
 * changed.
 */
export async function pageHasUnpublishedChanges(
  db: Kysely<Database>,
  tenantId: string,
  page: PageRow,
  publishedContentJson: string | null,
): Promise<boolean> {
  const scopedDb = scoped(db, tenantId);
  const collabState = await scopedDb
    .selectFrom('page_collab_state')
    .select('updated_at')
    .where('page_id', '=', page.id)
    .executeTakeFirst();
  if (collabState === undefined) {
    return false;
  }
  const lastPublish = await scopedDb
    .selectFrom('page_versions')
    .select('created_at')
    .where('page_id', '=', page.id)
    .orderBy('version', 'desc')
    .limit(1)
    .executeTakeFirst();
  let changed =
    lastPublish === undefined || Number(collabState.updated_at) > Number(lastPublish.created_at);
  if (changed && page.status === 'published' && publishedContentJson !== null) {
    changed = !(await liveEqualsPublished(tenantId, page.id, publishedContentJson, db));
  }
  return changed;
}

/**
 * The publish step shared by `pages.publish` (card 20) and the MCP live
 * write helper (card D4) — never a second copy. `content` becomes the
 * published state; the caller has already ensured the live document holds
 * it. Moves the row (version bump, `page_versions` entry with the call
 * channel as source, published flag, optional rename) in one transaction
 * and stamps the committed status afterwards (card U1). Lookups run in the
 * caller before this opens the transaction (SQLite single-connection
 * doctrine).
 */
export async function publishPageCore(
  ctx: ServiceContext,
  tenantId: string,
  page: PageRow,
  content: unknown,
  title?: string,
): Promise<{ version: number }> {
  try {
    validateDoc(content);
  } catch (error) {
    throw new ValidationError([
      {
        path: 'contentJson',
        message: error instanceof Error ? error.message : String(error),
      },
    ]);
  }
  const newTitle = title ?? page.title;
  // Slugs are derived from the title and carry no uniqueness constraint
  // (card 14): a new slug only appears when the title actually changed.
  const slug = title !== undefined && title !== page.title ? slugify(newTitle) : page.slug;
  const version = page.version + 1;
  const contentJson = JSON.stringify(content);
  const now = ctx.now().getTime();
  const authorId = ctx.user!.id;
  const result = await ctx.db.transaction().execute(async (trx) => {
    const db = scoped(trx, tenantId);
    await db
      .updateTable('pages')
      .set({
        content_json: contentJson,
        title: newTitle,
        slug,
        version,
        status: 'published',
        updated_at: now,
        updated_by: authorId,
      })
      .where('id', '=', page.id)
      .where('deleted_at', 'is', null)
      .execute();
    await db
      .insertInto('page_versions', {
        id: newId(),
        page_id: page.id,
        version,
        title: newTitle,
        content_json: contentJson,
        author_id: authorId,
        // Spec 04: the version remembers how it arrived — ui, mcp or import.
        source: ctx.source,
        created_at: now,
        updated_at: now,
        created_by: authorId,
        updated_by: authorId,
      })
      .execute();
    return { version };
  });
  // Card U1: connected editors only notice the new status through the
  // document, so the committed status rides along as a live-document stamp.
  // It runs after the commit — clients refetched by it must see the
  // published state, never the one before.
  await stampPageStatus(tenantId, page.id, 'published');
  return result;
}

export const pagesGetService = defineService({
  name: 'pages.get',
  description:
    "Reads one page: structure, published content, breadcrumb (organization, project, book, chapter, parent pages) and the caller's role. Drafts are visible to editors only — readers get 404 on them.",
  input: z.object({ id: idSchema }),
  output: pageSchema.extend({
    contentJson: z.string().nullable(),
    role: objectRoleSchema,
    breadcrumb: breadcrumbSchema,
    // Card U6 read-view meta line: last change time plus the updater's
    // display name (null when the account left).
    updatedAt: z.number().int(),
    updatedByName: z.string().nullable(),
    // Card 24 (spec 04 "Publish and versions"): true while the live
    // collaboration state is newer than the last publish.
    hasUnpublishedChanges: z.boolean(),
  }),
  // The engine resolves pages through their book and 404s deleted pages or
  // deleted-ancestor chains; `read` maps to reader-or-above (spec 03).
  permission: {
    action: 'read',
    object: (input) => ({ type: 'page', id: input.id }),
  },
  http: { method: 'GET', path: '/api/pages/:id' },
  mcp: { tool: 'get_page_meta' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Reading pages');
    const db = scoped(ctx.db, tenantId);
    // The pipeline consulted the same resolution (memoised on the request),
    // so this is free and only widens the result into the response.
    const role = await effectiveRole(ctx, { type: 'page', id });
    const page = await livePageRow(ctx.db, tenantId, id);
    if (page === undefined) {
      throw new NotFoundError();
    }
    // Spec 04: drafts are visible to editors only — for readers a draft
    // page answers exactly like a missing one.
    if (page.status === 'draft' && role !== 'editor' && role !== 'admin') {
      throw new NotFoundError();
    }
    // Breadcrumb. The engine guarantees the book chain is live; the
    // live-row guards keep the answer aligned with the card 12/13 doctrine
    // that soft-deleted containers are invisible — a page whose chapter or
    // parent page is trashed is invisible with it.
    const book = await db
      .selectFrom('books')
      .select(['id', 'project_id', 'name'])
      .where('id', '=', page.bookId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (book === undefined) {
      throw new NotFoundError();
    }
    const project = await db
      .selectFrom('projects')
      .select(['id', 'organization_id', 'name'])
      .where('id', '=', book.project_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (project === undefined) {
      throw new NotFoundError();
    }
    const organization = await db
      .selectFrom('organizations')
      .select(['id', 'name'])
      .where('id', '=', project.organization_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (organization === undefined) {
      throw new NotFoundError();
    }
    let chapter: { id: string; title: string } | null = null;
    if (page.chapterId !== null) {
      const chapterRow = await liveChapterRow(ctx.db, tenantId, page.chapterId);
      if (chapterRow === undefined) {
        throw new NotFoundError();
      }
      chapter = { id: chapterRow.id, title: chapterRow.title };
    }
    // Ancestors nearest-first, then reversed to root-most first. The cap is
    // a cycle guard for malformed data; real chains are far shorter.
    const ancestors: { id: string; title: string }[] = [];
    let cursor: string | null = page.parentPageId;
    while (cursor !== null) {
      if (ancestors.length >= 100) {
        throw new NotFoundError();
      }
      const ancestor = await db
        .selectFrom('pages')
        .select(['id', 'title', 'parent_page_id'])
        .where('id', '=', cursor)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      if (ancestor === undefined) {
        throw new NotFoundError();
      }
      ancestors.push({ id: ancestor.id, title: ancestor.title });
      cursor = ancestor.parent_page_id;
    }
    // Published content (spec 01): pages.content_json holds the last
    // published version. The same read carries the read-view meta line
    // (card U6): updated_at plus the updater's display name. users is a
    // global table and left-joins like in the versions service — a departed
    // account yields a null name, never a lost row.
    const contentRow = await db
      .selectFrom('pages')
      .leftJoin('users', 'users.id', 'pages.updated_by')
      .select([
        'pages.content_json',
        'pages.updated_at',
        'pages.updated_by',
        'users.name as updated_by_name',
      ])
      .where('pages.id', '=', id)
      .executeTakeFirst();
    // Card 24 (spec 04 "Publish and versions"): unpublished changes are the
    // live collaboration state being newer than the last publish. The last
    // publish time comes from the newest `page_versions` row — every publish
    // inserts one, while `pages.updated_at` also moves on renames; a page
    // without versions (draft) counts any stored collab state as unpublished.
    // Card U1 refines this for PUBLISHED pages: the toggle may only offer
    // "Unpublish" when the live state really EQUALS the published content,
    // and writes with equal content (debounced store right after a publish,
    // a status stamp) do move timestamps. The timestamp check stays as the
    // cheap pre-filter; only when it signals a change does the content
    // comparison decide, and undecidable states count as changed.
    const hasUnpublishedChanges = await pageHasUnpublishedChanges(
      ctx.db,
      tenantId,
      page,
      contentRow?.content_json ?? null,
    );
    return {
      ...page,
      contentJson: contentRow?.content_json ?? null,
      updatedAt: Number(contentRow?.updated_at ?? 0),
      updatedByName:
        (contentRow?.updated_by ?? null) === null ? null : (contentRow?.updated_by_name ?? null),
      hasUnpublishedChanges,
      role,
      breadcrumb: {
        organization: { id: organization.id, title: organization.name },
        project: { id: project.id, title: project.name },
        book: { id: book.id, title: book.name },
        chapter,
        parents: ancestors.reverse(),
      },
    };
  },
});

/** Content plus optional title rename for one publish (card 20). The
 * content is `z.unknown()` because the editor schema — not Zod — decides
 * what a valid document is (`validateDoc`), same doctrine as `pages.create`.
 * Omitting `contentJson` publishes the live collaboration state instead
 * (card 23b, spec 04 "Publish and versions"). */
const publishInputSchema = z.object({
  id: idSchema,
  contentJson: z.unknown().optional(),
  title: titleSchema.optional(),
});

export const pagesPublishService = defineService({
  name: 'pages.publish',
  description:
    'Publishes a page. Without contentJson the current collaboration state becomes the published content; with it the JSON is validated against the shared editor schema, applied to the live document and published. Increments the version, marks the page published and records a page_versions row (source: the call channel). Optionally renames the page in the same step; a renamed page gets a new URL slug. Requires edit on the book.',
  input: publishInputSchema,
  output: z.object({ version: z.number().int() }),
  // The engine resolves pages through their book (spec 03: pages have no
  // own grants), so this is the `edit` gate of spec 04 — readers get 403.
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'page', id: input.id }),
  },
  http: { method: 'POST', path: '/api/pages/:id/publish' },
  mcp: { tool: 'publish_page' },
  handler: async (ctx, input) => {
    const { tenantId } = requireTenantContext(ctx, 'Publishing pages');
    // Lookups run before the transaction opens: on SQLite it owns the only
    // connection, so a read through `ctx.db` inside it would wait forever.
    const page = await livePageRow(ctx.db, tenantId, input.id);
    if (page === undefined) {
      throw new NotFoundError();
    }
    let content: unknown;
    if (input.contentJson === undefined) {
      // Publish what the editors have right now: the live document, else the
      // stored draft state, else the previously published content — that
      // cascade is exactly `getLiveJson`, and it can only return null for a
      // page that does not exist (already excluded above).
      content = (await getLiveJson(tenantId, input.id, ctx.db)) ?? emptyDoc();
    } else {
      content = input.contentJson;
    }
    // The document decides 400 vs. accepted before anything is written, so
    // an invalid doc cannot bump a version half-way (same ordering doctrine
    // as `pages.create`, card 19).
    try {
      validateDoc(content);
    } catch (error) {
      throw new ValidationError([
        {
          path: 'contentJson',
          message: error instanceof Error ? error.message : String(error),
        },
      ]);
    }
    // Card D5 (docs/spec/12): BPMN blocks are validated and laid out here
    // too — the live-document publish path validates exactly like the
    // contentJson path. If normalisation changed the source, the live
    // document is reconciled below so live, draft and published state all
    // carry the storable version.
    const beforeBpmn = canonicalJson(content);
    content = await normaliseBpmnDoc(content);
    const bpmnNormalised = canonicalJson(content) !== beforeBpmn;
    if (input.contentJson !== undefined || bpmnNormalised) {
      // Server-supplied content (MCP, import, restore) also reaches the live
      // document so connected editors see it (card 23b). It runs before the
      // transaction opens: its store path must never wait on SQLite's only
      // connection. An infrastructure failure here fails the publish — half
      // the instance looking at different content is the worse outcome.
      await replaceContent(tenantId, input.id, content);
    }
    return publishPageCore(ctx, tenantId, page, content, input.title);
  },
});

/** Unpublish input (card U1): the page alone — nothing else changes. */
const unpublishInputSchema = z.object({ id: idSchema });

export const pagesUnpublishService = defineService({
  name: 'pages.unpublish',
  description:
    'Sets a published page back to draft (spec 04 "Publish and versions", card U1). The published content, the version counter and the page_versions history stay untouched — no new version is created. From then on the page behaves like a never-published draft: visible to editors and admins only, hidden from readers everywhere (page read, tree, overview, search, internal links). Re-publishing later creates the next version as usual. Already an unpublished draft? Idempotent success. Requires edit on the book.',
  input: unpublishInputSchema,
  output: z.object({ status: z.literal('draft') }),
  // The same `edit` gate as publish (spec 03/04): readers never unpublish.
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'page', id: input.id }),
  },
  http: { method: 'POST', path: '/api/pages/:id/unpublish' },
  mcp: { tool: 'unpublish_page' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Unpublishing pages');
    // Lookups before the transaction (SQLite doctrine, see publish).
    const page = await livePageRow(ctx.db, tenantId, id);
    if (page === undefined) {
      throw new NotFoundError();
    }
    if (page.status === 'draft') {
      // Idempotent: nothing to undo, and no stamp churn on documents that
      // did not see a status change.
      return { status: 'draft' as const };
    }
    // Status only. content_json, version and the page_versions history keep
    // their values — an unpublish is a visibility flip, not a content
    // operation (card U1; spec 04 keeps "restore creates a new version" to
    // mean the next publish). updated_at/updated_by stay untouched too:
    // they answer "when did the content change last", and it did not.
    await ctx.db.transaction().execute(async (trx) => {
      await scoped(trx, tenantId)
        .updateTable('pages')
        .set({ status: 'draft' })
        .where('id', '=', id)
        .where('deleted_at', 'is', null)
        .execute();
    });
    // After the commit, same reasoning as in publish: the stamp is the
    // propagation channel for connected clients.
    await stampPageStatus(tenantId, id, 'draft');
    return { status: 'draft' as const };
  },
});

/** Page services registered with every instance. */
export const pageServices = [
  pagesCreateService,
  pagesGetService,
  pagesPublishService,
  pagesUnpublishService,
];
