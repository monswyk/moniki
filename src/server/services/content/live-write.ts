import { createHash } from 'node:crypto';
import type { JSONContent } from '@tiptap/core';
import { prosemirrorJSONToYDoc, yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
import * as Y from 'yjs';
import { emptyDoc, getEditorSchema, validateDoc } from '../../../shared/editor/schema.js';
import { ensureBlockIdsJson } from '../../../shared/editor/blockId.js';
import {
  applyBpmnNormalisations,
  BpmnChangedConcurrentlyError,
  collectBpmnNormalisations,
} from '../diagrams/bpmn.js';
import { getLiveJson, isLiveBound, withLiveDoc } from '../../collab/live.js';
import { scoped } from '../../db/repositories/scoped.js';
import type { ServiceContext } from '../define.js';
import { NotFoundError, ValidationError, VersionConflictError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/organizations.js';
import {
  canonicalJson,
  livePageRow,
  pageHasUnpublishedChanges,
  publishPageCore,
  slugify,
} from './pages.js';

/**
 * SHA-256 over the canonical JSON of a page document (card D4). `get_page`
 * publishes it as `contentHash`; `update_page` must present it back as
 * `base_hash` so a full replacement can never overwrite content the agent
 * has not seen — even within one version, whose number only moves on
 * publishes.
 */
export function contentHash(doc: unknown): string {
  return createHash('sha256').update(canonicalJson(doc), 'utf8').digest('hex');
}

export interface LiveWriteRequest {
  pageId: string;
  /** The `pages.version` the caller read; a mismatch answers
   * `version_conflict` and writes nothing (docs/spec/06, docs/spec/12). */
  baseVersion: number;
  /** `contentHash` the caller read, or null to skip the content guard
   * (`edit_section` guards by version only — it never replaces unseen
   * blocks wholesale). */
  baseHash: string | null;
  /**
   * Pure transformation from the document as read to the document to store.
   * It runs inside the live document's single Yjs transaction and sees any
   * concurrent edit that is already in the document, so edits in other
   * blocks survive (docs/spec/12 "MCP write semantics"). Throwing from here
   * — a validation failure, an ambiguous heading — aborts the write.
   */
  change: (current: unknown) => unknown;
  /** Optional rename applied with the write (card D4 `update_page.title`). */
  title?: string;
}

export interface LiveWriteOutcome {
  version: number;
  /** True when this write was published; false when it stayed a draft. */
  published: boolean;
}

/**
 * Shared write path for Markdown content changes (card D4; card D8 reuses
 * it for the import flows). Semantics, fixed by card D4 and docs/spec/12:
 *
 * - `base_version` must still equal `pages.version`, otherwise
 *   `version_conflict` (HTTP 409, details carry the current version) and
 *   nothing is written;
 * - the change is applied to the live Yjs document in one transaction, so
 *   concurrent edits in other blocks survive;
 * - the result must pass `validateDoc` before anything is stored;
 * - a new version (source from `ctx.source`, e.g. `mcp`) is published only
 *   when the page was published and had no pending changes BEFORE this
 *   write — a page with foreign pending changes keeps the write in the
 *   draft, the published content stays untouched. Returns `{ version,
 *   published }`.
 *
 * All lookups and role checks run before a transaction opens (SQLite single
 * connection). Publishing goes through `publishPageCore` — never a copy of
 * the publish logic.
 */
export async function writeLivePage(
  ctx: ServiceContext,
  request: LiveWriteRequest,
): Promise<LiveWriteOutcome> {
  const { tenantId } = requireTenantContext(ctx, 'Writing page content');
  const page = await livePageRow(ctx.db, tenantId, request.pageId);
  if (page === undefined) {
    throw new NotFoundError();
  }
  if (page.version !== request.baseVersion) {
    throw new VersionConflictError(page.version);
  }
  const publishedRow = await scoped(ctx.db, tenantId)
    .selectFrom('pages')
    .select('content_json')
    .where('id', '=', request.pageId)
    .executeTakeFirst();
  const pendingBefore = await pageHasUnpublishedChanges(
    ctx.db,
    tenantId,
    page,
    publishedRow?.content_json ?? null,
  );

  const validateAgainstSchema = (doc: unknown): void => {
    try {
      validateDoc(doc);
    } catch (error) {
      throw new ValidationError([
        {
          path: 'markdown',
          message: error instanceof Error ? error.message : String(error),
        },
      ]);
    }
  };

  // Card D5 (docs/spec/12): BPMN validation and layout cannot await inside
  // the Yjs transaction, so the diagram sources of the prospective document
  // are normalised up-front into `bpmnCache` — an invalid source fails here,
  // before anything is written. The transaction applies the cached results
  // synchronously; a source the preparation did not see means BPMN content
  // changed concurrently, answered as `version_conflict` with nothing
  // written (the caller re-reads and retries).
  const bpmnCache = new Map<string, string>();
  const prepareBpmn = async (current: unknown): Promise<void> => {
    const candidate = ensureBlockIdsJson(request.change(current) as JSONContent);
    validateAgainstSchema(candidate);
    await collectBpmnNormalisations(candidate, bpmnCache);
  };

  const mutate = (current: unknown): unknown => {
    if (request.baseHash !== null && contentHash(current) !== request.baseHash) {
      throw new VersionConflictError(page.version);
    }
    const result = ensureBlockIdsJson(request.change(current) as JSONContent);
    validateAgainstSchema(result);
    try {
      return applyBpmnNormalisations(result, bpmnCache);
    } catch (error) {
      if (error instanceof BpmnChangedConcurrentlyError) {
        throw new VersionConflictError(page.version);
      }
      throw error;
    }
  };

  let next: unknown;
  if (isLiveBound()) {
    // Read, transform and store run inside one Yjs transaction: a
    // concurrent edit already in the document is part of `current` and
    // therefore survives; a hash or validation failure throws before the
    // fragment moves, so nothing is written on a rejected write.
    await prepareBpmn((await getLiveJson(tenantId, request.pageId, ctx.db)) ?? emptyDoc());
    await withLiveDoc(tenantId, request.pageId, (document) => {
      const fragment = document.getXmlFragment('default');
      const result = mutate(yXmlFragmentToProsemirrorJSON(fragment));
      next = result;
      const seeded = prosemirrorJSONToYDoc(getEditorSchema(), result as JSONContent, 'default');
      try {
        fragment.delete(0, fragment.length);
        Y.applyUpdate(document, Y.encodeStateAsUpdate(seeded));
      } finally {
        seeded.destroy();
      }
    });
  } else {
    // No collab server in this process: the getLiveJson cascade (stored
    // draft state, else published content) is the current live state, and
    // the result is stored as draft state — the same portable upsert the
    // collab server's storeDocument uses — so every reader cascade sees
    // exactly one new version of the document.
    const current = (await getLiveJson(tenantId, request.pageId, ctx.db)) ?? emptyDoc();
    await prepareBpmn(current);
    next = mutate(current);
    const seeded = prosemirrorJSONToYDoc(getEditorSchema(), next as JSONContent, 'default');
    try {
      const update = Y.encodeStateAsUpdate(seeded);
      const state = Buffer.from(update.buffer, update.byteOffset, update.byteLength);
      const now = ctx.now().getTime();
      await ctx.db.transaction().execute(async (trx) => {
        const db = scoped(trx, tenantId);
        const existing = await db
          .selectFrom('page_collab_state')
          .select('page_id')
          .where('page_id', '=', request.pageId)
          .executeTakeFirst();
        if (existing === undefined) {
          await db
            .insertInto('page_collab_state', {
              page_id: request.pageId,
              ydoc: state,
              updated_at: now,
            })
            .execute();
        } else {
          await db
            .updateTable('page_collab_state')
            .set({ ydoc: state, updated_at: now })
            .where('page_id', '=', request.pageId)
            .execute();
        }
      });
    } finally {
      seeded.destroy();
    }
  }
  if (next === undefined) {
    // The binding flipped between the check and the callback; nothing was
    // written and the caller can retry.
    throw new Error(`live page write did not run for page "${request.pageId}"`);
  }

  if (page.status !== 'published' || pendingBefore) {
    // The write stays a draft (docs/spec/12: never publish foreign changes
    // implicitly). A rename still moves on the row — it is the caller's own
    // edit, not the pending content of someone else.
    if (request.title !== undefined && request.title !== page.title) {
      const now = ctx.now().getTime();
      const authorId = ctx.user!.id;
      await ctx.db.transaction().execute(async (trx) => {
        await scoped(trx, tenantId)
          .updateTable('pages')
          .set({
            title: request.title!,
            slug: slugify(request.title!),
            updated_at: now,
            updated_by: authorId,
          })
          .where('id', '=', request.pageId)
          .where('deleted_at', 'is', null)
          .execute();
      });
    }
    return { version: page.version, published: false };
  }
  const published = await publishPageCore(ctx, tenantId, page, next, request.title);
  return { version: published.version, published: true };
}
