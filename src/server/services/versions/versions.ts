import { z } from 'zod';
import type { JSONContent } from '@tiptap/core';
import { diffDocs } from '../../../shared/editor/diff.js';
import { emptyDoc } from '../../../shared/editor/schema.js';
import { getLiveJson } from '../../collab/live.js';
import { scoped } from '../../db/repositories/scoped.js';
import type { Database } from '../../db/schema.js';
import { effectiveRole } from '../../permissions/engine.js';
import { livePageRow, pagesPublishService } from '../content/pages.js';
import { defineService, type ServiceContext } from '../define.js';
import { NotFoundError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/organizations.js';
import type { Kysely } from 'kysely';

/**
 * Page version services (docs/spec/04 "Publish and versions", card 28):
 * history list, single version, block-level diff (incl. `to=live` for the
 * unpublished working state) and restore. All reads sit behind `read` on the
 * page; restore is the only write and re-enters the publish path through
 * `pages.publish`, so a restore produces version n+1 with the old content,
 * updates `pages.content_json` and reaches the live document (card 23b).
 *
 * Draft doctrine (spec 04: drafts are visible to editors only): readers get
 * the same 404 on a draft page's versions that `pages.get` gives on the page
 * itself, so history cannot leak unpublished content.
 */

const ID_MAX = 64;

const idSchema = z.string().min(1).max(ID_MAX);

/** A path/query version reference; HTTP hands these over as strings. */
const versionSchema = z.coerce.number().int().min(0);

/** The `to` side of a diff may additionally address the live state. */
const versionOrLiveSchema = z.union([versionSchema, z.literal('live')]);

/** Mirror of `BlockChange` from `src/shared/editor/diff.ts` as a Zod schema
 * (the diff result crosses the output-validation boundary as plain JSON). */
const inlineOpSchema = z.object({
  type: z.enum(['equal', 'insert', 'delete']),
  text: z.string(),
});
const blockSummarySchema = z.object({
  blockId: z.string().nullable(),
  type: z.string(),
  text: z.string(),
});
const blockChangeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('added'),
    index: z.number().int(),
    block: blockSummarySchema,
  }),
  z.object({
    kind: z.literal('removed'),
    index: z.number().int(),
    block: blockSummarySchema,
  }),
  z.object({
    kind: z.literal('changed'),
    blockId: z.string().nullable(),
    type: z.string(),
    from: z.number().int(),
    to: z.number().int(),
    keys: z.array(z.string()),
    textDiff: z.array(inlineOpSchema).optional(),
  }),
  z.object({
    kind: z.literal('moved'),
    blockId: z.string().nullable(),
    type: z.string(),
    from: z.number().int(),
    to: z.number().int(),
  }),
]);

const sourceSchema = z.enum(['ui', 'mcp', 'import']);

interface VersionedPage {
  tenantId: string;
  title: string;
}

/**
 * The guard shared by all version reads: the page must be live and inside
 * the caller's tenant, and a draft page must not reveal its history to
 * readers (same 404 doctrine as `pages.get`, spec 04).
 */
async function versionReadablePage(
  ctx: ServiceContext,
  id: string,
  feature: string,
): Promise<VersionedPage> {
  const { tenantId } = requireTenantContext(ctx, feature);
  const page = await livePageRow(ctx.db, tenantId, id);
  if (page === undefined) {
    throw new NotFoundError();
  }
  const role = await effectiveRole(ctx, { type: 'page', id });
  if (page.status === 'draft' && role !== 'editor' && role !== 'admin') {
    throw new NotFoundError();
  }
  return { tenantId, title: page.title };
}

/** One stored version row, or 404 — the row never leaks across tenants
 * because the read goes through `scoped()`. */
async function versionRow(
  db: Kysely<Database>,
  tenantId: string,
  pageId: string,
  version: number,
): Promise<{ title: string; content_json: string }> {
  const row = await scoped(db, tenantId)
    .selectFrom('page_versions')
    .select(['title', 'content_json'])
    .where('page_id', '=', pageId)
    .where('version', '=', version)
    .executeTakeFirst();
  if (row === undefined) {
    throw new NotFoundError();
  }
  return row;
}

/** Stored documents are written by `pages.publish` after `validateDoc`, so
 * unparsable JSON is a corrupted store, not user input — a plain error
 * surfaces as 500 instead of blaming a request that never carried it. */
function parseStoredDoc(raw: string): JSONContent {
  return JSON.parse(raw) as JSONContent;
}

export const versionsListService = defineService({
  name: 'versions.list',
  description:
    'Lists the published versions of a page newest first with version, title, author, source and creation time; supports limit/offset paging.',
  input: z.object({
    id: idSchema,
    limit: z.coerce.number().int().min(1).max(200).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  }),
  output: z.object({
    items: z.array(
      z.object({
        version: z.number().int(),
        title: z.string(),
        /** null when the stored author id has no user row (authors outlive
         * their user rows by schema design). */
        author: z.object({ id: z.string(), name: z.string() }).nullable(),
        source: sourceSchema,
        createdAt: z.number(),
      }),
    ),
    total: z.number().int(),
  }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'page', id: input.id }),
  },
  http: { method: 'GET', path: '/api/pages/:id/versions' },
  mcp: { tool: 'get_history' },
  handler: async (ctx, { id, limit, offset }) => {
    const { tenantId } = await versionReadablePage(ctx, id, 'Reading page history');
    const db = scoped(ctx.db, tenantId);
    const rows = await db
      .selectFrom('page_versions')
      .leftJoin('users', 'users.id', 'page_versions.author_id')
      .select([
        'page_versions.version',
        'page_versions.title',
        'page_versions.author_id',
        'page_versions.source',
        'page_versions.created_at',
        'users.name as author_name',
      ])
      .where('page_id', '=', id)
      .orderBy('version', 'desc')
      .limit(limit)
      .offset(offset)
      .execute();
    const totalRow = await db
      .selectFrom('page_versions')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('page_id', '=', id)
      .executeTakeFirst();
    return {
      items: rows.map((row) => ({
        version: Number(row.version),
        title: row.title,
        author:
          row.author_id === null || row.author_name === null
            ? null
            : { id: row.author_id, name: row.author_name },
        source: row.source,
        createdAt: Number(row.created_at),
      })),
      total: Number(totalRow?.count ?? 0),
    };
  },
});

export const versionsGetService = defineService({
  name: 'versions.get',
  description:
    'Reads one published version of a page: its title and stored ProseMirror JSON content.',
  input: z.object({ id: idSchema, version: versionSchema }),
  output: z.object({
    version: z.number().int(),
    title: z.string(),
    contentJson: z.string(),
  }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'page', id: input.id }),
  },
  http: { method: 'GET', path: '/api/pages/:id/versions/:version' },
  mcp: { tool: 'get_version' },
  handler: async (ctx, { id, version }) => {
    const { tenantId } = await versionReadablePage(ctx, id, 'Reading page versions');
    const row = await versionRow(ctx.db, tenantId, id, version);
    return { version, title: row.title, contentJson: row.content_json };
  },
});

export const versionsDiffService = defineService({
  name: 'versions.diff',
  description:
    'Diffs two versions of a page at block level (added, removed, moved, changed with word-level inline text diffs, collapsed unchanged count). `to` may be "live" to diff the unpublished working state against a version.',
  input: z.object({ id: idSchema, from: versionSchema, to: versionOrLiveSchema }),
  output: z.object({
    from: z.object({ version: z.number().int(), title: z.string() }),
    to: z.object({ version: z.union([z.number().int(), z.literal('live')]), title: z.string() }),
    changes: z.array(blockChangeSchema),
    unchanged: z.number().int(),
  }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'page', id: input.id }),
  },
  http: { method: 'GET', path: '/api/pages/:id/diff' },
  mcp: { tool: 'diff_versions' },
  handler: async (ctx, { id, from, to }) => {
    const { tenantId, title: liveTitle } = await versionReadablePage(ctx, id, 'Reading page diffs');
    const fromRow = await versionRow(ctx.db, tenantId, id, from);
    let toTitle: string;
    let toDoc: JSONContent;
    if (to === 'live') {
      // The working state: live document, else stored draft state, else the
      // published content — the same cascade `pages.publish` uses (card 23b);
      // the page's existence was just proven, so null cannot happen.
      toDoc = (await getLiveJson(tenantId, id, ctx.db)) ?? emptyDoc();
      toTitle = liveTitle;
    } else {
      const toRow = await versionRow(ctx.db, tenantId, id, to);
      toTitle = toRow.title;
      toDoc = parseStoredDoc(toRow.content_json);
    }
    const result = diffDocs(parseStoredDoc(fromRow.content_json), toDoc);
    return {
      from: { version: from, title: fromRow.title },
      to: { version: to, title: toTitle },
      ...result,
    };
  },
});

export const versionsRestoreService = defineService({
  name: 'versions.restore',
  description:
    'Restores a published version: its content is published as a new version through the regular publish path, updating the page and the live document (restore never rewrites history). Requires edit on the book.',
  input: z.object({ id: idSchema, version: versionSchema }),
  output: z.object({ version: z.number().int() }),
  // `edit` on the page (resolved to the book): readers get 403 before the
  // handler runs. Editors may restore draft pages too, so the draft guard of
  // the read services deliberately does not apply here.
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'page', id: input.id }),
  },
  http: { method: 'POST', path: '/api/pages/:id/versions/:version/restore' },
  mcp: { tool: 'restore_version' },
  handler: async (ctx, { id, version }) => {
    const { tenantId } = requireTenantContext(ctx, 'Restoring page versions');
    const page = await livePageRow(ctx.db, tenantId, id);
    if (page === undefined) {
      throw new NotFoundError();
    }
    const row = await versionRow(ctx.db, tenantId, id, version);
    // Re-entering `pages.publish` keeps every publish invariant intact:
    // validation, the live-document apply (replaceContent), the version bump
    // and the page_versions row — all with this call's source and author.
    return pagesPublishService.handler(ctx, { id, contentJson: parseStoredDoc(row.content_json) });
  },
});

/** Version services registered with every instance (card 28). */
export const versionServices = [
  versionsListService,
  versionsGetService,
  versionsDiffService,
  versionsRestoreService,
];
