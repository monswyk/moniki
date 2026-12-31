/**
 * Transfer service (card V10, docs/spec/13 §10): copy or move a wiki page
 * into a vault (as a Markdown file with its attachments beside it) or a
 * vault file into the wiki (as a draft page with its embeds as page
 * attachments). One service family: the check run the drop dialog shows
 * before anything happens, the transfer itself, and the Undo the toast
 * offers for 10 seconds.
 *
 * Rules the card fixes (they read oddly elsewhere and are deliberate):
 * - `check` changes nothing and names exactly what the conversion changes
 *   or loses (spec 13 §10's list narrowed to the card's concrete points);
 * - `move` = copy plus trashing the source inside ONE transaction, and it
 *   is only offered when the actor may delete the source (task 4);
 * - page -> vault mirrors sub-pages into a folder named after the page,
 *   but only when the dialog asked (`includeSubPages`, task 3);
 * - every copy SHARES its storage key with the source row: no transfer and
 *   no undo ever writes or deletes a storage object (the ledger rule of
 *   card 21 — an object only goes away with its last row).
 */

import { z } from 'zod';
import type { JSONContent } from '@tiptap/core';
import { ensureBlockIdsJson } from '../../shared/editor/blockId.js';
import { validateDoc } from '../../shared/editor/schema.js';
import { docToMarkdown, markdownToDoc } from '../../shared/markdown/index.js';
import {
  VAULT_EMBED_NODE_PREFIX,
  countWikiFeatures,
  firstHeadingTitle,
  prepareVaultMarkdown,
  stackColumns,
  tagImageEmbeds,
  vaultFileNameFromTitle,
  vaultifyWikiMarkdown,
  type VaultLinkReplacement,
} from '../../shared/transfers/index.js';
import { scoped } from '../db/repositories/scoped.js';
import { newId } from '../db/util.js';
import type { ObjectRole, PageVersionSource } from '../db/schema.js';
import type { Database } from '../db/schema.js';
import type { Kysely } from 'kysely';
import { effectiveRole } from '../permissions/engine.js';
import { getLiveJson } from '../collab/live.js';
import { defineService, type ServiceContext } from './define.js';
import { FileTooLargeError, ForbiddenError, NotFoundError, ValidationError } from './errors.js';
import { requireTenantContext } from './hierarchy/spaces.js';
import { nextPosition } from './hierarchy/position.js';
import { livePageRow, slugify } from './content/pages.js';
import {
  MAX_FILE_BYTES,
  assertPathLength,
  chainProtected,
  folderPrefix,
  liveNodeRow,
  liveVaultRow,
  nameKeyOf,
  nodePath,
  requireVaultWrite,
  requireVaultsEnabled,
  sha256Hex,
  utf8ByteLength,
  type VaultDb,
} from './vaults/guard.js';
import { insertFileVersion } from './vaults/versions-shared.js';
import { reresolveVaultLinks, subtreeIds, syncFileLinks } from './vaults/links.js';
import { publishVaultNodeEvent } from './vaults/live.js';
import { uniqueName } from './vaults/naming.js';

const idSchema = z.string().min(1).max(64);

/** One side of a transfer. `vaultFile` is the draggable vault kind only —
 * folders stay inside the vault (card V10 task 5: a vault folder never
 * enters the wiki, and neither the MCP tool nor the picker accept one). */
const sourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('page'), id: idSchema }),
  z.object({ kind: z.literal('vaultFile'), vaultId: idSchema, nodeId: idSchema }),
]);

/** The other side. Exactly one wiki placement; vault files land in a
 * folder or at the vault root (`folderId` null/absent). */
const targetSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('wiki'),
      bookId: idSchema.optional(),
      chapterId: idSchema.optional(),
      pageId: idSchema.optional(),
    })
    .refine(
      (input) =>
        [input.bookId, input.chapterId, input.pageId].filter((v) => v !== undefined).length === 1,
      { message: 'Provide exactly one of bookId, chapterId or pageId' },
    ),
  z.object({
    kind: z.literal('vault'),
    vaultId: idSchema,
    folderId: idSchema.nullable().optional(),
  }),
]);

const NOTE_CODES = [
  'comments',
  'inlineComments',
  'versionsKept',
  'permissionsKept',
  'columnsStacked',
  'mergedCells',
  'imagesCopied',
  'attachmentsCopied',
  'pageLinksKept',
  'frontmatterDropped',
  'rawAsCode',
  'vaultLinksKept',
  'historyLeftBehind',
  'linksUnresolved',
] as const;

const roleGate = { action: 'authenticated' } as const;

const RANK: Record<ObjectRole, number> = { none: 0, reader: 1, editor: 2, admin: 3 };

function isEditorRole(role: ObjectRole): boolean {
  return RANK[role] >= RANK.editor;
}

/** The undo payload the web toast hands back verbatim within its 10 s. */
const undoSchema = z.object({
  createdIds: z.array(idSchema).max(300),
  trashed: z
    .object({
      kind: z.enum(['page', 'vaultNode']),
      vaultId: idSchema.nullable(),
      ids: z.array(idSchema).max(2000),
      deletedAt: z.number().int(),
    })
    .nullable(),
});

const checkOutput = z.object({
  direction: z.enum(['pageToVault', 'vaultToWiki']),
  sourceTitle: z.string(),
  targetTitle: z.string(),
  /** Name the new object would get (collisions resolved already). */
  suggestedName: z.string(),
  /** Page sources with live sub-pages: the dialog asks about them. */
  hasSubPages: z.boolean(),
  /** Move is offered only when the source may be trashed (task 4). */
  canMove: z.boolean(),
  notes: z.array(z.object({ code: z.enum(NOTE_CODES), count: z.number().int().optional() })),
});

const transferOutput = z.object({
  kind: z.enum(['vaultNode', 'page']),
  id: z.string(),
  name: z.string(),
  /** Route that opens the new object (tree selection follows it). */
  route: z.string(),
  vaultId: z.string().nullable(),
  moved: z.boolean(),
  undo: undoSchema,
});

type TransferResult = z.infer<typeof transferOutput>;

// ------------------------------------------------------------ shared loading

interface PageSource {
  id: string;
  title: string;
  role: ObjectRole;
}

async function loadPageSource(
  ctx: ServiceContext,
  tenantId: string,
  id: string,
): Promise<PageSource> {
  const role = await effectiveRole(ctx, { type: 'page', id });
  if (role === 'none') {
    throw new NotFoundError();
  }
  const page = await livePageRow(ctx.db, tenantId, id);
  if (page === undefined) {
    throw new NotFoundError();
  }
  // Drafts are invisible to readers (spec 04) — a reader may not even copy
  // one out of the wiki.
  if (page.status === 'draft' && !isEditorRole(role)) {
    throw new NotFoundError();
  }
  return { id: page.id, title: page.title, role };
}

/** Live descendant page ids of `pageId`, the page itself excluded. */
async function liveDescendantPageIds(db: VaultDb, pageId: string): Promise<string[]> {
  const out: string[] = [];
  let frontier = [pageId];
  const seen = new Set<string>([pageId]);
  while (frontier.length > 0) {
    const rows = await db
      .selectFrom('pages')
      .select('id')
      .where('parent_page_id', 'in', frontier)
      .where('deleted_at', 'is', null)
      .execute();
    const next: string[] = [];
    for (const row of rows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        out.push(row.id);
        next.push(row.id);
      }
    }
    frontier = next;
  }
  return out;
}

/** The content a transfer copies: the live working state for an editor
 * ("live content", card V10 task 3), the stored state for a reader. */
async function pageContentFor(
  ctx: ServiceContext,
  tenantId: string,
  page: { id: string; contentJson: string | null },
  editor: boolean,
): Promise<JSONContent> {
  if (editor) {
    const live = await getLiveJson(tenantId, page.id, ctx.db);
    if (live !== null) {
      return live as JSONContent;
    }
  }
  return page.contentJson === null
    ? { type: 'doc', content: [] }
    : (JSON.parse(page.contentJson) as JSONContent);
}

interface VaultSource {
  vaultId: string;
  vaultName: string;
  nodeId: string;
  name: string;
  content: string;
  path: string;
  /** The vault role of the actor (move eligibility, task 4). */
  role: ObjectRole;
  protectedChain: boolean;
}

async function loadVaultSource(
  ctx: ServiceContext,
  tenantId: string,
  vaultId: string,
  nodeId: string,
): Promise<VaultSource> {
  const db = scoped(ctx.db, tenantId);
  const vault = await liveVaultRow(db, vaultId);
  if (vault === undefined) {
    throw new NotFoundError();
  }
  const role = await effectiveRole(ctx, { type: 'vault', id: vaultId });
  if (role === 'none' || role === undefined) {
    throw new NotFoundError();
  }
  const node = await liveNodeRow(db, vaultId, nodeId);
  if (node === undefined || node.kind !== 'file') {
    throw new NotFoundError('Only vault files can be transferred');
  }
  const path = await nodePath(db, vaultId, nodeId);
  const protectedChain = node.protected || (await chainProtected(db, vaultId, nodeId));
  return {
    vaultId,
    vaultName: vault.name,
    nodeId,
    name: node.name,
    content: node.content ?? '',
    path: path ?? node.name,
    role,
    protectedChain,
  };
}

interface TargetInfo {
  title: string;
  /** Vault target: the folder the file lands in (null = vault root). */
  folderId: string | null;
  vaultId: string | null;
  bookId: string | null;
  chapterId: string | null;
  parentPageId: string | null;
}

async function resolveWikiTarget(
  ctx: ServiceContext,
  tenantId: string,
  input: {
    bookId?: string | undefined;
    chapterId?: string | undefined;
    pageId?: string | undefined;
  },
): Promise<TargetInfo> {
  const db = scoped(ctx.db, tenantId);
  if (input.pageId !== undefined) {
    const role = await effectiveRole(ctx, { type: 'page', id: input.pageId });
    if (!isEditorRole(role)) {
      throw new ForbiddenError();
    }
    const parent = await livePageRow(ctx.db, tenantId, input.pageId);
    if (parent === undefined) {
      throw new NotFoundError();
    }
    return {
      title: parent.title,
      folderId: null,
      vaultId: null,
      bookId: parent.bookId,
      chapterId: parent.chapterId,
      parentPageId: parent.id,
    };
  }
  if (input.chapterId !== undefined) {
    const role = await effectiveRole(ctx, { type: 'chapter', id: input.chapterId });
    if (!isEditorRole(role)) {
      throw new ForbiddenError();
    }
    const row = await db
      .selectFrom('chapters')
      .select(['id', 'title', 'book_id'])
      .where('id', '=', input.chapterId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (row === undefined) {
      throw new NotFoundError();
    }
    return {
      title: row.title,
      folderId: null,
      vaultId: null,
      bookId: row.book_id,
      chapterId: row.id,
      parentPageId: null,
    };
  }
  const bookId = input.bookId!;
  const role = await effectiveRole(ctx, { type: 'book', id: bookId });
  if (!isEditorRole(role)) {
    throw new ForbiddenError();
  }
  const row = await db
    .selectFrom('books')
    .select(['id', 'name'])
    .where('id', '=', bookId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (row === undefined) {
    throw new NotFoundError();
  }
  return {
    title: row.name,
    folderId: null,
    vaultId: null,
    bookId,
    chapterId: null,
    parentPageId: null,
  };
}

async function resolveVaultTarget(
  ctx: ServiceContext,
  tenantId: string,
  input: { vaultId: string; folderId?: string | null | undefined },
): Promise<TargetInfo> {
  const db = scoped(ctx.db, tenantId);
  const vault = await liveVaultRow(db, input.vaultId);
  if (vault === undefined) {
    throw new NotFoundError();
  }
  const folderId = input.folderId ?? null;
  let title = vault.name;
  if (folderId !== null) {
    const folder = await liveNodeRow(db, input.vaultId, folderId);
    if (folder === undefined || folder.kind !== 'folder') {
      throw new NotFoundError('Target folder not found');
    }
    title = folder.name;
  }
  // Throws for readers and for non-admins below a protected folder
  // (spec 13 §6) — the check run's target gate doubles as the write gate.
  await requireVaultWrite(ctx, tenantId, input.vaultId, folderId);
  return {
    title,
    folderId,
    vaultId: input.vaultId,
    bookId: null,
    chapterId: null,
    parentPageId: null,
  };
}

// ---------------------------------------------------------------- name rules

/** Sibling names live in the database; `uniqueName` judges synchronously, so
 * the parent's live name keys are preloaded once and the set grows with
 * every allocation (a concurrent insert races like every other vault write
 * — the unique index stays the backstop). */
async function siblingTaken(
  db: VaultDb,
  vaultId: string,
  parentId: string | null,
): Promise<Set<string>> {
  const rows = await db
    .selectFrom('vault_nodes')
    .select('name_key')
    .where('vault_id', '=', vaultId)
    .where('parent_id', parentId === null ? 'is' : '=', parentId)
    .where('deleted_at', 'is', null)
    .execute();
  return new Set(rows.map((row) => row.name_key));
}

function allocateName(taken: Set<string>, desired: string): string {
  const name = uniqueName(desired, (candidate) => taken.has(nameKeyOf(candidate)));
  taken.add(nameKeyOf(name));
  return name;
}

// ------------------------------------------------------------- vault inserts

/** One new vault file with version row and link extraction — the exact
 * column set of `vaults.write_file`'s create path (card V8). */
async function insertVaultFile(
  db: VaultDb,
  input: {
    vaultId: string;
    parentId: string | null;
    name: string;
    content: string;
    ctx: ServiceContext;
    now: number;
  },
): Promise<string> {
  const top = await db
    .selectFrom('vault_nodes')
    .select('position')
    .where('vault_id', '=', input.vaultId)
    .where('parent_id', input.parentId === null ? 'is' : '=', input.parentId)
    .where('deleted_at', 'is', null)
    .orderBy('position', 'desc')
    .limit(1)
    .executeTakeFirst();
  const id = newId();
  const userId = input.ctx.user!.id;
  await db
    .insertInto('vault_nodes', {
      id,
      vault_id: input.vaultId,
      parent_id: input.parentId,
      kind: 'file',
      name: input.name,
      name_key: nameKeyOf(input.name),
      protected: false,
      content: input.content,
      content_hash: sha256Hex(input.content),
      version: 1,
      mime: 'text/markdown',
      size: utf8ByteLength(input.content),
      storage_key: null,
      sha256: null,
      position: nextPosition([Number(top?.position ?? 0)]),
      created_at: input.now,
      updated_at: input.now,
      created_by: userId,
      updated_by: userId,
    })
    .execute();
  await insertFileVersion(db, {
    nodeId: id,
    version: 1,
    content: input.content,
    authorId: userId,
    source: input.ctx.source as PageVersionSource,
    tokenName: input.ctx.tokenName,
    now: input.now,
  });
  await syncFileLinks(db, id, input.content, { now: input.now, userId });
  return id;
}

/** One new vault attachment node referencing an EXISTING storage object.
 * The blob is shared with the source row — this never writes storage and no
 * undo path here ever deletes a storage key. */
async function insertVaultAttachment(
  db: VaultDb,
  input: {
    vaultId: string;
    parentId: string | null;
    name: string;
    mime: string;
    size: number;
    storageKey: string;
    sha256: string;
    now: number;
    userId: string | null;
  },
): Promise<string> {
  const top = await db
    .selectFrom('vault_nodes')
    .select('position')
    .where('vault_id', '=', input.vaultId)
    .where('parent_id', input.parentId === null ? 'is' : '=', input.parentId)
    .where('deleted_at', 'is', null)
    .orderBy('position', 'desc')
    .limit(1)
    .executeTakeFirst();
  const id = newId();
  await db
    .insertInto('vault_nodes', {
      id,
      vault_id: input.vaultId,
      parent_id: input.parentId,
      kind: 'attachment',
      name: input.name,
      name_key: nameKeyOf(input.name),
      protected: false,
      content: '',
      content_hash: null,
      version: 1,
      mime: input.mime,
      size: input.size,
      storage_key: input.storageKey,
      sha256: input.sha256,
      position: nextPosition([Number(top?.position ?? 0)]),
      created_at: input.now,
      updated_at: input.now,
      created_by: input.userId,
      updated_by: input.userId,
    })
    .execute();
  return id;
}

async function insertVaultFolder(
  db: VaultDb,
  input: { vaultId: string; parentId: string | null; name: string; now: number; userId: string },
): Promise<string> {
  const top = await db
    .selectFrom('vault_nodes')
    .select('position')
    .where('vault_id', '=', input.vaultId)
    .where('parent_id', input.parentId === null ? 'is' : '=', input.parentId)
    .where('deleted_at', 'is', null)
    .orderBy('position', 'desc')
    .limit(1)
    .executeTakeFirst();
  const id = newId();
  await db
    .insertInto('vault_nodes', {
      id,
      vault_id: input.vaultId,
      parent_id: input.parentId,
      kind: 'folder',
      name: input.name,
      name_key: nameKeyOf(input.name),
      protected: false,
      content: '',
      content_hash: null,
      version: 1,
      mime: null,
      size: null,
      storage_key: null,
      sha256: null,
      position: nextPosition([Number(top?.position ?? 0)]),
      created_at: input.now,
      updated_at: input.now,
      created_by: input.userId,
      updated_by: input.userId,
    })
    .execute();
  return id;
}

// ----------------------------------------------------------- page -> vault

interface PageBundle {
  pageId: string;
  title: string;
  doc: JSONContent;
  parentId: string | null;
}

/** Extract every attachment id an image or attachment block references. */
function collectAttachmentIds(doc: JSONContent): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) {
      return;
    }
    for (const node of nodes) {
      if (typeof node !== 'object' || node === null) {
        continue;
      }
      const record = node as Record<string, unknown>;
      if (record.type === 'image' || record.type === 'attachment') {
        const attrs = (record.attrs ?? {}) as Record<string, unknown>;
        const id = String(attrs['attachmentId'] ?? '');
        if (id !== '' && !seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      }
      walk(record['content']);
    }
  };
  walk(doc.content);
  return out;
}

async function tenantKeyOf(db: Kysely<Database>, tenantId: string): Promise<string> {
  // `tenants` is not tenant-scoped — only the unscoped handle may read it.
  const row = await db
    .selectFrom('tenants')
    .select('key')
    .where('id', '=', tenantId)
    .executeTakeFirst();
  return row?.key ?? '';
}

/** The server twin of `vaultFileHref` (the web module stays web-only). */
function vaultRoute(tenantKey: string, vaultId: string, nodeId: string): string {
  return `/t/${tenantKey}/v/${vaultId}/${nodeId}`;
}

/** Resolve `[[target]]`/`![[target]]` of one vault file against the live
 * tree of its vault: full path first, then a case-insensitive unique name
 * (optionally with the `.md` suffix); an image attachment embed becomes an
 * attachment-copy placeholder, everything else links to the vault route. */
async function buildVaultResolver(
  db: VaultDb,
  vaultId: string,
  tenantKey: string,
): Promise<(target: string, embed: boolean) => VaultLinkReplacement | null> {
  const rows = await db
    .selectFrom('vault_nodes')
    .select(['id', 'name', 'parent_id', 'kind', 'mime'])
    .where('vault_id', '=', vaultId)
    .where('deleted_at', 'is', null)
    .execute();
  const byId = new Map(rows.map((row) => [row.id, row]));
  type VaultRowRef = (typeof rows)[number];
  const pathOf = (id: string): string => {
    const parts: string[] = [];
    let cursor: string | null = id;
    const guard = new Set<string>();
    while (cursor !== null && byId.has(cursor) && !guard.has(cursor)) {
      guard.add(cursor);
      const row = byId.get(cursor) as VaultRowRef;
      parts.unshift(row.name);
      cursor = row.parent_id;
    }
    return parts.join('/');
  };
  const lowerPath = new Map<string, (typeof rows)[number]>();
  const lowerName = new Map<string, (typeof rows)[number] | 'ambiguous'>();
  for (const row of rows) {
    if (row.kind === 'folder') {
      continue;
    }
    lowerPath.set(pathOf(row.id).toLowerCase(), row);
    const key = row.name.toLowerCase();
    lowerName.set(key, lowerName.has(key) ? 'ambiguous' : row);
  }
  return (target, embed) => {
    const clean = target.replace(/^\.\//, '').trim().toLowerCase();
    if (clean === '') {
      return null;
    }
    let hit =
      lowerPath.get(clean) ??
      lowerPath.get(`${clean}.md`) ??
      lowerPath.get(`${clean}.md`.toLowerCase());
    if (hit === undefined) {
      const byName = lowerName.get(clean) ?? lowerName.get(`${clean}.md`);
      hit = byName === 'ambiguous' || byName === undefined ? undefined : byName;
    }
    if (hit === undefined) {
      return null;
    }
    const alt = target.trim();
    if (embed && hit.kind === 'attachment' && (hit.mime ?? '').startsWith('image/')) {
      return { href: VAULT_EMBED_NODE_PREFIX + hit.id, embed: true, alt: hit.name };
    }
    return { href: vaultRoute(tenantKey, vaultId, hit.id), embed: false, alt };
  };
}

const TITLE_MAX = 200;

async function runPageToVault(
  ctx: ServiceContext,
  tenantId: string,
  source: PageSource,
  target: TargetInfo,
  includeSubPages: boolean,
  move: boolean,
): Promise<TransferResult> {
  const db0 = scoped(ctx.db, tenantId);
  const tenantKey = await tenantKeyOf(ctx.db, tenantId);
  const editor = isEditorRole(source.role);
  const userId = ctx.user!.id;
  const now = ctx.now().getTime();
  const vaultId = target.vaultId!;

  // Everything that touches ctx.db runs BEFORE the transaction opens
  // (single-connection rule, card V8).
  const bundles: PageBundle[] = [];
  const rootRow = await db0
    .selectFrom('pages')
    .select(['id', 'content_json'])
    .where('id', '=', source.id)
    .executeTakeFirstOrThrow();
  bundles.push({
    pageId: source.id,
    title: source.title,
    doc: await pageContentFor(
      ctx,
      tenantId,
      { id: source.id, contentJson: rootRow.content_json },
      editor,
    ),
    parentId: null,
  });
  if (includeSubPages) {
    for (const pageId of await liveDescendantPageIds(db0, source.id)) {
      const row = await db0
        .selectFrom('pages')
        .select(['id', 'title', 'content_json', 'parent_page_id'])
        .where('id', '=', pageId)
        .executeTakeFirstOrThrow();
      bundles.push({
        pageId,
        title: row.title,
        doc: await pageContentFor(
          ctx,
          tenantId,
          { id: pageId, contentJson: row.content_json },
          editor,
        ),
        parentId: row.parent_page_id,
      });
    }
  }
  const hasChildren = new Set<string>();
  for (const bundle of bundles) {
    if (bundle.parentId !== null) {
      hasChildren.add(bundle.parentId);
    }
  }

  const events: { nodeId: string; path: string }[] = [];
  const result = await ctx.db.transaction().execute(async (trx) => {
    const db = scoped(trx, tenantId);
    const createdIds: string[] = [];
    const folderOf = new Map<string, string | null>();

    // Pass 1 (ancestors first): a page WITH children gets a folder of its
    // name; its own file lives inside (card V10 task 3).
    for (const bundle of bundles) {
      const inherited =
        bundle.parentId === null
          ? target.folderId
          : (folderOf.get(bundle.parentId) ?? target.folderId);
      if (hasChildren.has(bundle.pageId)) {
        const taken = await siblingTaken(db, vaultId, inherited);
        const name = allocateName(taken, vaultFileNameFromTitle(bundle.title));
        const folderId = await insertVaultFolder(db, {
          vaultId,
          parentId: inherited,
          name,
          now,
          userId,
        });
        createdIds.push(folderId);
        folderOf.set(bundle.pageId, folderId);
      } else {
        folderOf.set(bundle.pageId, inherited);
      }
    }

    // Pass 2 (leaves first, so parents land above their sub-pages).
    let rootFileId = '';
    let rootFileName = '';
    for (const bundle of [...bundles].reverse()) {
      const parentId = folderOf.get(bundle.pageId) ?? target.folderId;
      const taken = await siblingTaken(db, vaultId, parentId);

      // Referenced page attachments become vault files FIRST, so their
      // final names are known when the Markdown is rewritten (task 3).
      const nameByAttachment = new Map<string, string>();
      const referenceIds = collectAttachmentIds(bundle.doc);
      if (referenceIds.length > 0) {
        const rows = await db
          .selectFrom('attachments')
          .select(['id', 'filename', 'mime', 'size', 'storage_key', 'sha256'])
          .where('page_id', '=', bundle.pageId)
          .where('id', 'in', referenceIds)
          .execute();
        const order = new Map(rows.map((row) => [row.id, referenceIds.indexOf(row.id)]));
        rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
        for (const row of rows) {
          const name = allocateName(taken, vaultFileNameFromTitle(row.filename));
          const attachmentNodeId = await insertVaultAttachment(db, {
            vaultId,
            parentId,
            name,
            mime: row.mime,
            size: Number(row.size),
            storageKey: row.storage_key,
            sha256: row.sha256,
            now,
            userId,
          });
          createdIds.push(attachmentNodeId);
          nameByAttachment.set(row.id, name);
        }
      }

      const stacked = stackColumns(bundle.doc);
      const tagged = tagImageEmbeds(
        stacked,
        (attachmentId) => nameByAttachment.get(attachmentId) ?? null,
      );
      let markdown: string;
      try {
        markdown = docToMarkdown(tagged);
      } catch (error) {
        throw new ValidationError([
          {
            path: 'source',
            message: error instanceof Error ? error.message : String(error),
          },
        ]);
      }
      const rewritten = vaultifyWikiMarkdown(markdown, {
        attachmentName: (attachmentId) => nameByAttachment.get(attachmentId) ?? null,
        pageHref: (href) => {
          // A `/t/<key>/page/...` link already IS the page's address and is
          // kept verbatim; only the internal `moniki://page/<id>` form needs
          // the tenant key added. (The id is a canonical uuid — splitting on
          // '-' would chop it, so the href is never segmented.)
          if (href.startsWith('moniki://page/')) {
            const id = href.slice('moniki://page/'.length);
            return id === '' ? null : `/t/${tenantKey}/page/${id}`;
          }
          return href;
        },
      });
      if (utf8ByteLength(rewritten.markdown) > MAX_FILE_BYTES) {
        throw new FileTooLargeError(
          `The page converts to ${utf8ByteLength(rewritten.markdown)} bytes; vault files are limited to ${MAX_FILE_BYTES} bytes`,
        );
      }
      const name = allocateName(taken, `${vaultFileNameFromTitle(bundle.title)}.md`);
      const prefix = (await folderPrefix(db, vaultId, parentId)) ?? '';
      assertPathLength(prefix + name);
      const fileId = await insertVaultFile(db, {
        vaultId,
        parentId,
        name,
        content: rewritten.markdown,
        ctx,
        now,
      });
      createdIds.push(fileId);
      events.push({ nodeId: fileId, path: prefix + name });
      if (bundle.pageId === source.id) {
        rootFileId = fileId;
        rootFileName = name;
      }
    }

    let trashed: z.infer<typeof undoSchema>['trashed'] = null;
    if (move) {
      const ids = [source.id, ...(await liveDescendantPageIds(db, source.id))];
      await db
        .updateTable('pages')
        .set({ deleted_at: now, updated_at: now, updated_by: userId })
        .where('id', 'in', ids)
        .where('deleted_at', 'is', null)
        .execute();
      trashed = { kind: 'page', vaultId: null, ids, deletedAt: now };
    }
    await reresolveVaultLinks(db, vaultId);
    return {
      createdIds,
      rootFileId,
      rootFileName,
      trashed,
    };
  });

  for (const event of events) {
    publishVaultNodeEvent(ctx, 'created', {
      vaultId,
      nodeId: event.nodeId,
      path: event.path,
      version: 1,
    });
  }
  return {
    kind: 'vaultNode',
    id: result.rootFileId,
    name: result.rootFileName,
    route: vaultRoute(tenantKey, vaultId, result.rootFileId),
    vaultId,
    moved: move,
    undo: { createdIds: result.createdIds, trashed: result.trashed },
  };
}

// ----------------------------------------------------------- vault -> wiki

async function runVaultToWiki(
  ctx: ServiceContext,
  tenantId: string,
  source: VaultSource,
  target: TargetInfo,
  move: boolean,
): Promise<TransferResult> {
  const db0 = scoped(ctx.db, tenantId);
  const tenantKey = await tenantKeyOf(ctx.db, tenantId);
  const userId = ctx.user!.id;
  const now = ctx.now().getTime();

  // Conversion runs outside the transaction (pure text work).
  const resolve = await buildVaultResolver(db0, source.vaultId, tenantKey);
  const prep = prepareVaultMarkdown(source.content, resolve);
  let doc: JSONContent;
  try {
    doc = ensureBlockIdsJson(markdownToDoc(prep.markdown) as JSONContent);
  } catch (error) {
    throw new ValidationError([
      {
        path: 'source',
        message: error instanceof Error ? error.message : String(error),
      },
    ]);
  }
  const baseName = source.name.replace(/\.md$/i, '');
  const title = (firstHeadingTitle(doc) ?? baseName).slice(0, TITLE_MAX) || 'Untitled';

  // Embed placeholders get their future attachment ids up front so the doc
  // can be stored fully resolved in one insert.
  const embedIds: string[] = [];
  const collectEmbeds = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) {
      return;
    }
    for (const node of nodes) {
      if (typeof node !== 'object' || node === null) {
        continue;
      }
      const record = node as Record<string, unknown>;
      if (record.type === 'image') {
        const src = String((record.attrs as Record<string, unknown> | undefined)?.['src'] ?? '');
        if (src.startsWith(VAULT_EMBED_NODE_PREFIX)) {
          embedIds.push(src.slice(VAULT_EMBED_NODE_PREFIX.length));
        }
      }
      collectEmbeds(record['content']);
    }
  };
  collectEmbeds(doc.content);
  const embedRows = embedIds.length
    ? await db0
        .selectFrom('vault_nodes')
        .select(['id', 'name', 'mime', 'size', 'storage_key', 'sha256'])
        .where('vault_id', '=', source.vaultId)
        .where('id', 'in', embedIds)
        .where('deleted_at', 'is', null)
        .execute()
    : [];
  const attachmentIdByVaultNode = new Map<string, string>();
  for (const row of embedRows) {
    attachmentIdByVaultNode.set(row.id, newId());
  }
  const resolveEmbeds = (nodes: unknown): JSONContent[] => {
    const out: JSONContent[] = [];
    if (!Array.isArray(nodes)) {
      return out;
    }
    for (const node of nodes) {
      if (typeof node !== 'object' || node === null) {
        continue;
      }
      const record = node as JSONContent & Record<string, unknown>;
      if (record.type === 'image') {
        const attrs = { ...(record.attrs ?? {}) } as Record<string, unknown>;
        const src = String(attrs['src'] ?? '');
        const vaultNodeId = src.startsWith(VAULT_EMBED_NODE_PREFIX)
          ? src.slice(VAULT_EMBED_NODE_PREFIX.length)
          : '';
        const attachmentId = attachmentIdByVaultNode.get(vaultNodeId);
        if (attachmentId !== undefined) {
          attrs['src'] = `moniki://attachment/${attachmentId}`;
          attrs['attachmentId'] = attachmentId;
          out.push({ ...record, attrs } as JSONContent);
          continue;
        }
        // The vault node vanished between passes: keep a plain link to it.
        out.push({
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: String(attrs['caption'] ?? vaultNodeId),
              marks: [
                {
                  type: 'link',
                  attrs: { href: vaultRoute(tenantKey, source.vaultId, vaultNodeId) },
                },
              ],
            },
          ],
        });
        continue;
      }
      if (record.content !== undefined) {
        out.push({ ...record, content: resolveEmbeds(record.content) } as JSONContent);
      } else {
        out.push(record);
      }
    }
    return out;
  };
  doc = { ...doc, content: resolveEmbeds(doc.content) } as JSONContent;
  try {
    validateDoc(doc);
  } catch (error) {
    throw new ValidationError([
      {
        path: 'source',
        message: error instanceof Error ? error.message : String(error),
      },
    ]);
  }

  const result = await ctx.db.transaction().execute(async (trx) => {
    const db = scoped(trx, tenantId);
    const pageId = newId();
    const slug = slugify(title); // Placement and position follow `pages.create` exactly (book-top pages
    // share the position grid with the book's chapters).
    const { bookId, chapterId, parentPageId } = target;
    let siblingQuery = db.selectFrom('pages').select('position').where('deleted_at', 'is', null);
    if (parentPageId !== null) {
      siblingQuery = siblingQuery.where('parent_page_id', '=', parentPageId);
    } else if (chapterId !== null) {
      siblingQuery = siblingQuery
        .where('book_id', '=', bookId!)
        .where('chapter_id', '=', chapterId)
        .where('parent_page_id', 'is', null);
    } else {
      siblingQuery = siblingQuery
        .where('book_id', '=', bookId!)
        .where('chapter_id', 'is', null)
        .where('parent_page_id', 'is', null);
    }
    const positions = (await siblingQuery.execute()).map((row) => Number(row.position));
    if (chapterId === null && parentPageId === null) {
      const chapterRows = await db
        .selectFrom('chapters')
        .select('position')
        .where('book_id', '=', bookId!)
        .where('deleted_at', 'is', null)
        .execute();
      positions.push(...chapterRows.map((row) => Number(row.position)));
    }
    await db
      .insertInto('pages', {
        id: pageId,
        book_id: bookId!,
        chapter_id: chapterId,
        parent_page_id: parentPageId,
        title,
        slug,
        content_json: JSON.stringify(doc),
        version: 0,
        status: 'draft',
        position: nextPosition(positions),
        created_at: now,
        updated_at: now,
        created_by: userId,
        updated_by: userId,
      })
      .execute();
    for (const row of embedRows) {
      await db
        .insertInto('attachments', {
          id: attachmentIdByVaultNode.get(row.id)!,
          page_id: pageId,
          filename: row.name,
          mime: row.mime ?? 'application/octet-stream',
          size: Number(row.size ?? 0),
          storage_key: row.storage_key!,
          sha256: row.sha256!,
          created_at: now,
          updated_at: now,
          created_by: userId,
          updated_by: userId,
        })
        .execute();
    }
    let trashed: z.infer<typeof undoSchema>['trashed'] = null;
    if (move) {
      const ids = [...(await subtreeIds(db, source.vaultId, source.nodeId))];
      await db
        .updateTable('vault_nodes')
        .set({ deleted_at: now, updated_at: now, updated_by: userId })
        .where('id', 'in', ids)
        .where('deleted_at', 'is', null)
        .execute();
      await reresolveVaultLinks(db, source.vaultId);
      trashed = { kind: 'vaultNode', vaultId: source.vaultId, ids, deletedAt: now };
    }
    return { pageId, slug, trashed };
  });

  if (move) {
    publishVaultNodeEvent(ctx, 'deleted', {
      vaultId: source.vaultId,
      nodeId: source.nodeId,
      path: source.path,
    });
  }
  return {
    kind: 'page',
    id: result.pageId,
    name: title,
    route: `/t/${tenantKey}/page/${result.pageId}${result.slug === '' ? '' : `-${result.slug}`}`,
    vaultId: null,
    moved: move,
    undo: { createdIds: [result.pageId], trashed: result.trashed },
  };
}

// ------------------------------------------------------------------ services

const directionGuard = (
  source: z.infer<typeof sourceSchema>,
  target: z.infer<typeof targetSchema>,
): void => {
  if (source.kind === 'page' && target.kind === 'wiki') {
    throw new ValidationError([
      { path: 'target', message: 'A page stays inside the wiki — use nodes.move for that' },
    ]);
  }
  if (source.kind === 'vaultFile' && target.kind === 'vault') {
    throw new ValidationError([
      {
        path: 'target',
        message: 'A vault file stays inside the vaults — use vaults.move_node for that',
      },
    ]);
  }
};

export const transfersCheckService = defineService({
  name: 'transfers.check',
  description:
    'Dry run of a space<->vault transfer: roles, names and the exact list of what the conversion changes or loses (comments, versions, permissions, columns, merged cells, raw blocks ...). Changes nothing.',
  input: z.object({ source: sourceSchema, target: targetSchema }),
  output: checkOutput,
  permission: roleGate,
  readOnly: true,
  mcp: { tool: 'transfer_check' },
  http: { method: 'POST', path: '/api/transfers/check' },
  handler: async (ctx, { source, target }) => {
    const { tenantId } = requireTenantContext(ctx, 'Transfers');
    directionGuard(source, target);
    if (source.kind === 'page') {
      await requireVaultsEnabled(ctx, tenantId);
      const [page, vaultTarget] = await Promise.all([
        loadPageSource(ctx, tenantId, source.id),
        resolveVaultTarget(
          ctx,
          tenantId,
          target.kind === 'vault' ? target : { vaultId: '', folderId: null },
        ),
      ]);
      const db = scoped(ctx.db, tenantId);
      const contentRow = await db
        .selectFrom('pages')
        .select(['id', 'content_json'])
        .where('id', '=', page.id)
        .executeTakeFirstOrThrow();
      const doc = await pageContentFor(
        ctx,
        tenantId,
        { id: page.id, contentJson: contentRow.content_json },
        isEditorRole(page.role),
      );
      const features = countWikiFeatures(doc);
      const commentRow = await db
        .selectFrom('comments')
        .select('id')
        .where('page_id', '=', page.id)
        .execute();
      const subIds = await liveDescendantPageIds(db, page.id);
      const notes: z.infer<typeof checkOutput>['notes'] = [];
      if (commentRow.length > 0) {
        notes.push({ code: 'comments', count: commentRow.length });
      }
      if (features.inlineComments > 0) {
        notes.push({ code: 'inlineComments', count: features.inlineComments });
      }
      notes.push({ code: 'versionsKept' });
      notes.push({ code: 'permissionsKept' });
      if (features.columns > 0) {
        notes.push({ code: 'columnsStacked', count: features.columns });
      }
      if (features.mergedCells > 0) {
        notes.push({ code: 'mergedCells', count: features.mergedCells });
      }
      if (features.images > 0) {
        notes.push({ code: 'imagesCopied', count: features.images });
      }
      if (features.attachments > 0) {
        notes.push({ code: 'attachmentsCopied', count: features.attachments });
      }
      if (features.pageLinks > 0) {
        notes.push({ code: 'pageLinksKept', count: features.pageLinks });
      }
      const taken = await siblingTaken(db, vaultTarget.vaultId!, vaultTarget.folderId);
      const desired = `${vaultFileNameFromTitle(page.title)}.md`;
      const name = uniqueName(desired, (candidate) => taken.has(nameKeyOf(candidate)));
      return {
        direction: 'pageToVault' as const,
        sourceTitle: page.title,
        targetTitle: vaultTarget.title,
        suggestedName: name,
        hasSubPages: subIds.length > 0,
        canMove: isEditorRole(page.role),
        notes,
      };
    }
    await requireVaultsEnabled(ctx, tenantId);
    const [vaultSource, wikiTarget] = await Promise.all([
      loadVaultSource(ctx, tenantId, source.vaultId, source.nodeId),
      resolveWikiTarget(
        ctx,
        tenantId,
        target.kind === 'wiki'
          ? { bookId: target.bookId, chapterId: target.chapterId, pageId: target.pageId }
          : {},
      ),
    ]);
    const tenantKey = await tenantKeyOf(ctx.db, tenantId);
    const resolve = await buildVaultResolver(
      scoped(ctx.db, tenantId),
      vaultSource.vaultId,
      tenantKey,
    );
    const prep = prepareVaultMarkdown(vaultSource.content, resolve);
    const notes: z.infer<typeof checkOutput>['notes'] = [];
    if (prep.frontmatter) {
      notes.push({ code: 'frontmatterDropped' });
    }
    if (prep.rawBlocks > 0) {
      notes.push({ code: 'rawAsCode', count: prep.rawBlocks });
    }
    if (prep.links > 0) {
      notes.push({ code: 'vaultLinksKept', count: prep.links });
    }
    if (prep.unresolved.length > 0) {
      notes.push({ code: 'linksUnresolved', count: prep.unresolved.length });
    }
    notes.push({ code: 'historyLeftBehind' });
    const docLike = markdownToDoc(prep.markdown) as JSONContent;
    const suggested = (firstHeadingTitle(docLike) ?? vaultSource.name.replace(/\.md$/i, '')).slice(
      0,
      TITLE_MAX,
    );
    return {
      direction: 'vaultToWiki' as const,
      sourceTitle: vaultSource.name,
      targetTitle: wikiTarget.title,
      suggestedName: suggested,
      hasSubPages: false,
      canMove:
        isEditorRole(vaultSource.role) &&
        (!vaultSource.protectedChain || vaultSource.role === 'admin'),
      notes,
    };
  },
});

export const transfersTransferService = defineService({
  name: 'transfers.transfer',
  description:
    'Copies (mode copy) or moves (mode move, copy plus trashing the source in one transaction) a wiki page into a vault folder as a Markdown file, or a vault file into the wiki as a draft page. Run transfers.check first; the undo payload lets the web toast reverse it within seconds.',
  input: z.object({
    source: sourceSchema,
    target: targetSchema,
    mode: z.enum(['copy', 'move']),
    includeSubPages: z.boolean().default(false),
  }),
  output: transferOutput,
  permission: roleGate,
  mcp: { tool: 'transfer' },
  http: { method: 'POST', path: '/api/transfers' },
  handler: async (ctx, { source, target, mode, includeSubPages }) => {
    const { tenantId } = requireTenantContext(ctx, 'Transfers');
    directionGuard(source, target);
    const move = mode === 'move';
    if (source.kind === 'page') {
      await requireVaultsEnabled(ctx, tenantId);
      const page = await loadPageSource(ctx, tenantId, source.id);
      if (move && !isEditorRole(page.role)) {
        throw new ForbiddenError('Moving needs edit on the source page');
      }
      const vaultTarget = await resolveVaultTarget(
        ctx,
        tenantId,
        target.kind === 'vault' ? target : { vaultId: '', folderId: null },
      );
      return runPageToVault(ctx, tenantId, page, vaultTarget, includeSubPages, move);
    }
    await requireVaultsEnabled(ctx, tenantId);
    const vaultSource = await loadVaultSource(ctx, tenantId, source.vaultId, source.nodeId);
    if (move) {
      if (!isEditorRole(vaultSource.role)) {
        throw new ForbiddenError('Moving needs edit on the source vault');
      }
      if (vaultSource.protectedChain && vaultSource.role !== 'admin') {
        throw new ForbiddenError(
          'Only vault admins may move content out of a protected folder (spec 13 §6).',
        );
      }
    }
    const wikiTarget = await resolveWikiTarget(
      ctx,
      tenantId,
      target.kind === 'wiki'
        ? { bookId: target.bookId, chapterId: target.chapterId, pageId: target.pageId }
        : {},
    );
    return runVaultToWiki(ctx, tenantId, vaultSource, wikiTarget, move);
  },
});

export const transfersUndoService = defineService({
  name: 'transfers.undo',
  description:
    'Reverses a fresh transfer: removes the created objects and restores the trashed source (the web toast offers this for 10 seconds after a transfer). Storage objects are never touched — every transfer copy shares its blob with the source row.',
  input: z.object({
    createdIds: z.array(idSchema).max(300),
    trashed: undoSchema.shape.trashed,
  }),
  output: z.object({ undone: z.literal(true) }),
  permission: roleGate,
  destructive: true,
  mcp: false,
  mcpReason: 'the 10-second web toast affordance, not an agent workflow',
  http: { method: 'POST', path: '/api/transfers/undo' },
  handler: async (ctx, { createdIds, trashed }) => {
    const { tenantId } = requireTenantContext(ctx, 'Transfers');
    const db0 = scoped(ctx.db, tenantId);
    // Role gates run OUTSIDE the transaction (SQLite rule, card V8).
    if (trashed !== null && trashed !== undefined) {
      if (trashed.kind === 'page') {
        const role = await effectiveRole(
          ctx,
          { type: 'page', id: trashed.ids[0]! },
          { allowDeleted: true },
        );
        if (!isEditorRole(role)) {
          throw new ForbiddenError();
        }
      } else {
        await requireVaultsEnabled(ctx, tenantId);
        const role = await effectiveRole(ctx, { type: 'vault', id: trashed.vaultId! });
        if (role === 'none' || role === undefined) {
          throw new NotFoundError();
        }
        if (!isEditorRole(role)) {
          throw new ForbiddenError();
        }
        if (await chainProtected(db0, trashed.vaultId!, trashed.ids[0]!)) {
          if (role !== 'admin') {
            throw new ForbiddenError(
              'Only vault admins may restore content below a protected folder (spec 13 §6).',
            );
          }
        }
      }
    }
    // Every created id is removed below, so each one passes the same object
    // gate the restore branch applies (review round 1, card V10): without it
    // any tenant member could hard-delete foreign rows by replaying a toast
    // payload. Ids that no longer exist stay a no-op (repeated undo).
    if (createdIds.length > 0) {
      const existingPages = new Set(
        (await db0.selectFrom('pages').select('id').where('id', 'in', createdIds).execute()).map(
          (r) => r.id,
        ),
      );
      for (const pageId of existingPages) {
        const role = await effectiveRole(ctx, { type: 'page', id: pageId }, { allowDeleted: true });
        if (!isEditorRole(role)) {
          throw new ForbiddenError();
        }
      }
      const candidateNodeIds = createdIds.filter((id) => !existingPages.has(id));
      if (candidateNodeIds.length > 0) {
        const nodes = await db0
          .selectFrom('vault_nodes')
          .select(['id', 'vault_id'])
          .where('id', 'in', candidateNodeIds)
          .execute();
        if (nodes.length > 0) {
          await requireVaultsEnabled(ctx, tenantId);
          const roles = new Map<string, Awaited<ReturnType<typeof effectiveRole>>>();
          for (const node of nodes) {
            let role = roles.get(node.vault_id);
            if (role === undefined) {
              role = await effectiveRole(ctx, { type: 'vault', id: node.vault_id });
              if (role === 'none' || role === undefined) {
                throw new NotFoundError();
              }
              if (!isEditorRole(role)) {
                throw new ForbiddenError();
              }
              roles.set(node.vault_id, role);
            }
            if ((await chainProtected(db0, node.vault_id, node.id)) && role !== 'admin') {
              throw new ForbiddenError(
                'Only vault admins may remove content below a protected folder (spec 13 §6).',
              );
            }
          }
        }
      }
    }
    const events: { kind: 'deleted' | 'restored'; vaultId: string; nodeId: string }[] = [];
    await ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      // Classify each created id by where it still lives.
      if (createdIds.length > 0) {
        const pageIds = new Set(
          (await db.selectFrom('pages').select('id').where('id', 'in', createdIds).execute()).map(
            (r) => r.id,
          ),
        );
        const vaultIds = createdIds.filter((id) => !pageIds.has(id));
        for (const pageId of pageIds) {
          await db.deleteFrom('attachments').where('page_id', '=', pageId).execute();
          await db.deleteFrom('vault_links').where('target_node_id', '=', pageId).execute();
          await db.deleteFrom('pages').where('id', '=', pageId).execute();
        }
        if (vaultIds.length > 0) {
          await db.deleteFrom('vault_file_versions').where('node_id', 'in', vaultIds).execute();
          await db.deleteFrom('vault_links').where('from_node_id', 'in', vaultIds).execute();
          await db.deleteFrom('vault_nodes').where('id', 'in', vaultIds).execute();
          for (const vaultId of new Set(vaultIds)) {
            await reresolveVaultLinks(db, vaultId);
          }
        }
      }
      if (trashed !== null && trashed !== undefined) {
        if (trashed.kind === 'page') {
          await db
            .updateTable('pages')
            .set({ deleted_at: null })
            .where('id', 'in', trashed.ids)
            .where('deleted_at', '=', trashed.deletedAt)
            .execute();
        } else {
          await db
            .updateTable('vault_nodes')
            .set({ deleted_at: null })
            .where('id', 'in', trashed.ids)
            .where('deleted_at', '=', trashed.deletedAt)
            .execute();
          await reresolveVaultLinks(db, trashed.vaultId!);
          events.push({ kind: 'restored', vaultId: trashed.vaultId!, nodeId: trashed.ids[0]! });
        }
      }
    });
    for (const event of events) {
      const path = await nodePath(scoped(ctx.db, tenantId), event.vaultId, event.nodeId);
      publishVaultNodeEvent(ctx, event.kind, {
        vaultId: event.vaultId,
        nodeId: event.nodeId,
        path: path ?? '',
      });
    }
    return { undone: true as const };
  },
});

export const transferServices = [
  transfersCheckService,
  transfersTransferService,
  transfersUndoService,
];
