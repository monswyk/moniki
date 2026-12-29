import { z } from 'zod';
import {
  parseVaultMarkdown,
  serializeVaultMarkdown,
  type VaultBlock,
  type VaultInlineNode,
  type VaultSourceDoc,
  type VaultTextRun,
} from '../../../shared/vault-markdown/index.js';
import { scoped } from '../../db/repositories/scoped.js';
import type { ObjectRole } from '../../db/schema.js';
import { newId } from '../../db/util.js';
import { defineService } from '../define.js';
import { NotFoundError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/spaces.js';
import {
  chainProtected,
  liveNodeRow,
  liveVaultRow,
  requireVaultRole,
  requireVaultsEnabled,
  sha256Hex,
  utf8ByteLength,
  type VaultDb,
} from './guard.js';
import { insertFileVersion, latestFileVersionRow } from './versions-shared.js';

/**
 * Vault links (card V3b, docs/spec/13 §7): extraction of `[[…]]`, `![[…]]`
 * and relative Markdown links on every write, resolution in the order of
 * spec 13 §7, the backlink and broken-link services and the link-text
 * rewrite that follows a rename or move.
 *
 * Resolved targets live in `vault_links.target_node_id`; the link rows of a
 * file are rewritten from scratch on every write of that file, and after
 * every mutation that can change resolution (create, rename, move, trash,
 * restore, purge, attachment upload) `reresolveVaultLinks` re-checks all
 * rows, so a target that appears later or disappears is reflected without
 * the writer having to know about it.
 *
 * A link target as written is never normalised into the file: only the
 * rewrite after a rename/move touches the text, and it goes through the V2
 * library so every byte outside the changed link span stays identical.
 *
 * Decisions (spec 13 §7 is silent): headings stored in `anchor` never take
 * part in resolution (a link is broken when its FILE is missing, matching
 * heading text would re-parse the whole vault per write); resolution and
 * names compare case-insensitively like spec 13 §2; an unresolvable
 * ambiguity that stays tied after the distance rule takes the
 * lexicographically smallest path; constructs the V2 parser keeps raw
 * (HTML, footnotes, …) cannot carry link rows because their text is not
 * modelled.
 */

// ---------------------------------------------------------------------------
// Written links: extraction
// ---------------------------------------------------------------------------

/** How a link was written; decides which rewrite rule applies. */
export type LinkVia = 'wiki' | 'embed' | 'image' | 'md';

export interface WrittenLink {
  target: string;
  anchor: string | null;
  via: LinkVia;
}

/** A URL/ href is relative when it names no scheme, no protocol-relative
 * host and is not a bare `#fragment`. */
function isRelative(url: string): boolean {
  return (
    url !== '' && !url.startsWith('#') && !url.startsWith('//') && !/^[a-z][a-z0-9+.-]*:/i.test(url)
  );
}

/** Split off the `#fragment` of an href/url (the anchor part of a Markdown
 * link or image). */
export function splitFragment(url: string): { path: string; anchor: string | null } {
  const hash = url.indexOf('#');
  return hash === -1
    ? { path: url, anchor: null }
    : { path: url.slice(0, hash), anchor: url.slice(hash + 1) };
}

/** Percent-decoding for hrefs; a malformed escape keeps the raw text. */
function decodeTarget(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Visit every inline node of a block (containers included), reporting the
 * links it carries. Blocks kept raw and code blocks are skipped — their
 * text is not modelled (V-E6). */
function eachInline(block: VaultBlock, visit: (node: VaultInlineNode) => void): void {
  if (block.node.type === 'raw' || block.node.type === 'codeBlock') {
    return;
  }
  const inlineList = (nodes: VaultInlineNode[]): void => {
    for (const node of nodes) {
      visit(node);
    }
  };
  const walk = (node: VaultBlock['node']): void => {
    switch (node.type) {
      case 'paragraph':
      case 'heading':
        inlineList(node.content);
        break;
      case 'blockquote':
      case 'callout':
        for (const child of node.content) {
          walk(child);
        }
        break;
      case 'bulletList':
      case 'orderedList':
        for (const item of node.items) {
          for (const child of item.content) {
            walk(child);
          }
        }
        break;
      case 'table':
        for (const cell of node.header) {
          inlineList(cell);
        }
        for (const row of node.rows) {
          for (const cell of row) {
            inlineList(cell);
          }
        }
        break;
      case 'image':
        visit({ type: 'image', url: node.url, alt: node.alt });
        break;
      default:
        break;
    }
  };
  walk(block.node);
}

/** The links written in one file, deduplicated by written text. */
export function extractWrittenLinks(content: string): WrittenLink[] {
  const doc = parseVaultMarkdown(content);
  const seen = new Set<string>();
  const links: WrittenLink[] = [];
  const push = (link: WrittenLink): void => {
    const key = `${link.via}\u0000${link.target}\u0000${link.anchor ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      links.push(link);
    }
  };
  for (const block of doc.blocks) {
    eachInline(block, (node) => {
      if (node.type === 'wikiLink') {
        push({ target: node.target, anchor: node.heading ?? null, via: 'wiki' });
      } else if (node.type === 'embed') {
        // the V2 model keeps `#Heading` inside the embed target; the row
        // stores path and anchor apart like every other link
        const { path, anchor } = splitFragment(node.target);
        push({ target: path, anchor, via: 'embed' });
      } else if (node.type === 'image') {
        const { path, anchor } = splitFragment(node.url);
        if (isRelative(path)) {
          push({ target: decodeTarget(path), anchor, via: 'image' });
        }
      } else if (node.type === 'text') {
        for (const mark of node.marks ?? []) {
          if (mark.type === 'link' && mark.href !== undefined) {
            const { path, anchor } = splitFragment(mark.href);
            if (isRelative(path)) {
              push({ target: decodeTarget(path), anchor, via: 'md' });
            }
          }
        }
      }
    });
  }
  return links;
}

// ---------------------------------------------------------------------------
// The resolution index of one vault
// ---------------------------------------------------------------------------

interface IndexNode {
  id: string;
  parentId: string | null;
  kind: 'folder' | 'file' | 'attachment';
  name: string;
  path: string;
}

export interface VaultLinkIndex {
  nodes: Map<string, IndexNode>;
  /** live folders/files/attachments by lower-cased full path */
  byPath: Map<string, IndexNode[]>;
  /** live files/attachments by lower-cased name */
  byName: Map<string, IndexNode[]>;
}

/** Load every live node of the vault once and index it; vaults are sized so
 * that this stays the cheapest correct resolution base. */
export async function buildVaultIndex(db: VaultDb, vaultId: string): Promise<VaultLinkIndex> {
  const rows = await db
    .selectFrom('vault_nodes')
    .select(['id', 'parent_id', 'kind', 'name'])
    .where('vault_id', '=', vaultId)
    .where('deleted_at', 'is', null)
    .execute();
  const byParent = new Map<string | null, typeof rows>();
  for (const row of rows) {
    const list = byParent.get(row.parent_id) ?? [];
    list.push(row);
    byParent.set(row.parent_id, list);
  }
  const nodes = new Map<string, IndexNode>();
  const byPath = new Map<string, IndexNode[]>();
  const byName = new Map<string, IndexNode[]>();
  const walk = (parentId: string | null, prefix: string, seen: Set<string>): void => {
    for (const row of byParent.get(parentId) ?? []) {
      if (seen.has(row.id)) {
        continue; // cycle guard for corrupted parent chains
      }
      seen.add(row.id);
      const path = prefix === '' ? row.name : `${prefix}/${row.name}`;
      const node: IndexNode = {
        id: row.id,
        parentId: row.parent_id,
        kind: row.kind,
        name: row.name,
        path,
      };
      nodes.set(row.id, node);
      if (row.kind !== 'folder') {
        // spec 13 §7 / card V5 task 4: names are compared NFC-normalised
        const pathKey = path.normalize('NFC').toLowerCase();
        (byPath.get(pathKey) ?? byPath.set(pathKey, []).get(pathKey)!).push(node);
        const nameKey = row.name.normalize('NFC').toLowerCase();
        (byName.get(nameKey) ?? byName.set(nameKey, []).get(nameKey)!).push(node);
      }
      walk(row.id, path, seen);
    }
  };
  walk(null, '', new Set());
  return { nodes, byPath, byName };
}

/** Resolve a written relative reference against the folder of the linking
 * file; `.` and `..` are applied, escaping the root yields null. */
function resolveRelative(folderPath: string, reference: string): string | null {
  const segments = folderPath === '' ? [] : folderPath.split('/');
  for (const part of reference.split('/')) {
    if (part === '' || part === '.') {
      continue;
    }
    if (part === '..') {
      if (segments.length === 0) {
        return null;
      }
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  return segments.join('/');
}

function pathSegments(path: string): string[] {
  return path === '' ? [] : path.split('/');
}

/** Steps up from the linking folder to the common folder (spec 13 §7:
 * "fewest path steps up to the common folder"). */
function distanceTo(sourceFolderPath: string, targetParentPath: string): number {
  const source = pathSegments(sourceFolderPath);
  const target = pathSegments(targetParentPath);
  let common = 0;
  while (
    common < source.length &&
    common < target.length &&
    source[common]!.toLowerCase() === target[common]!.toLowerCase()
  ) {
    common += 1;
  }
  return source.length - common;
}

function pickNearest(candidates: IndexNode[], sourceFolderPath: string): IndexNode {
  let best = candidates[0]!;
  let bestDistance = distanceTo(sourceFolderPath, parentPathOf(best));
  let bestKey = best.path.toLowerCase();
  for (const candidate of candidates.slice(1)) {
    const distance = distanceTo(sourceFolderPath, parentPathOf(candidate));
    const key = candidate.path.toLowerCase();
    if (distance < bestDistance || (distance === bestDistance && key < bestKey)) {
      best = candidate;
      bestDistance = distance;
      bestKey = key;
    }
  }
  return best;
}

function parentPathOf(node: IndexNode): string {
  if (node.parentId === null) {
    return '';
  }
  const parent = node.path.slice(0, node.path.length - node.name.length - 1);
  return parent;
}

function lookup(list: IndexNode[] | undefined): IndexNode[] {
  return list ?? [];
}

/**
 * The resolution order of spec 13 §7 for one written target:
 * 1. a `./`- or `../`-style relative reference resolves against the folder
 *    of the linking file (Markdown links are relative by definition);
 * 2. an exact path (with and without an implicit `.md`);
 * 3. a file name that is unique in the vault (implicit `.md` included);
 * 4. an ambiguous file name resolves to the nearest file, ties broken by
 *    the lexicographically smallest path.
 */
export function resolveWrittenTarget(
  index: VaultLinkIndex,
  sourceFolderPath: string,
  written: WrittenLink,
): IndexNode | null {
  // the comparison is NFC-normalised on both sides (card V5 task 4; the
  // stored text of the link itself is never rewritten)
  const target = written.target.normalize('NFC');
  const lower = target.toLowerCase();
  const wantsRelative =
    written.via === 'md' ||
    written.via === 'image' ||
    target.startsWith('./') ||
    target.startsWith('../');
  if (wantsRelative) {
    const rel = resolveRelative(sourceFolderPath, target);
    if (rel !== null) {
      const hit = lookup(index.byPath.get(rel.toLowerCase()))[0];
      if (hit !== undefined) {
        return hit;
      }
    }
  }
  const exact = lookup(index.byPath.get(lower));
  if (exact.length > 0) {
    return pickNearest(exact, sourceFolderPath);
  }
  const withMd = lookup(index.byPath.get(`${lower}.md`));
  if (withMd.length > 0) {
    return pickNearest(withMd, sourceFolderPath);
  }
  const byBase: IndexNode[] = [];
  const seen = new Set<string>();
  for (const candidate of [
    ...lookup(index.byName.get(lower)),
    ...(lower.endsWith('.md') ? [] : lookup(index.byName.get(`${lower}.md`))),
  ]) {
    if (!seen.has(candidate.id)) {
      seen.add(candidate.id);
      byBase.push(candidate);
    }
  }
  if (byBase.length === 0) {
    return null;
  }
  return pickNearest(byBase, sourceFolderPath);
}

// ---------------------------------------------------------------------------
// Row maintenance
// ---------------------------------------------------------------------------

interface LinkStamp {
  now: number;
  userId: string;
}

/** Rewrite the link rows of one file from its current content (targets
 * still unresolved — `reresolveVaultLinks` fills them in the same
 * transaction). Called by `vaults.write_file` after every write. */
export async function syncFileLinks(
  db: VaultDb,
  fileId: string,
  content: string,
  stamp: LinkStamp,
): Promise<void> {
  await db.deleteFrom('vault_links').where('from_node_id', '=', fileId).execute();
  for (const link of extractWrittenLinks(content)) {
    await db
      .insertInto('vault_links', {
        id: newId(),
        from_node_id: fileId,
        target_path: link.target,
        target_node_id: null,
        anchor: link.anchor,
        created_at: stamp.now,
        updated_at: stamp.now,
        created_by: stamp.userId,
        updated_by: stamp.userId,
      })
      .execute();
  }
}

/** Re-check every link row of the vault against the live tree and update
 * `target_node_id` where the answer changed. Runs after every mutation that
 * can move a target in or out of existence (create, write, rename, move,
 * trash, restore, purge, attachment upload). Rows of trashed files are left
 * untouched — they come back with the file. */
export async function reresolveVaultLinks(db: VaultDb, vaultId: string): Promise<void> {
  // two-step instead of a join: the tenant scope of `scoped` filters an
  // unqualified `tenant_id`, which a join on another tenant table would
  // make ambiguous
  const sources = await db
    .selectFrom('vault_nodes')
    .select(['id', 'parent_id'])
    .where('vault_id', '=', vaultId)
    .where('kind', '=', 'file')
    .where('deleted_at', 'is', null)
    .execute();
  if (sources.length === 0) {
    return;
  }
  const parentOf = new Map(sources.map((row) => [row.id, row.parent_id]));
  const rows = await db
    .selectFrom('vault_links')
    .select(['id', 'target_path', 'anchor', 'target_node_id', 'from_node_id'])
    .where('from_node_id', 'in', [...parentOf.keys()])
    .execute();
  if (rows.length === 0) {
    return;
  }
  const index = await buildVaultIndex(db, vaultId);
  for (const row of rows) {
    const parentId = parentOf.get(row.from_node_id) ?? null;
    const folder = parentId === null ? '' : (index.nodes.get(parentId)?.path ?? '');
    const resolved = resolveWrittenTarget(index, folder, {
      target: row.target_path,
      anchor: row.anchor,
      via: viaOf(row.target_path),
    });
    let next = resolved?.id ?? null;
    if (next === null && row.target_node_id !== null && index.nodes.has(row.target_node_id)) {
      // the written path no longer resolves (a rename elsewhere this file
      // may not rewrite, e.g. in a protected folder) but the bound node is
      // alive: keep the binding so the backlink and the future rewrite of
      // the stale text survive (spec 13 §7)
      next = row.target_node_id;
    }
    if (next !== row.target_node_id) {
      await db
        .updateTable('vault_links')
        .set({ target_node_id: next })
        .where('id', '=', row.id)
        .execute();
    }
  }
}

/** A stored row carries no `via`; the written text alone tells whether it
 * demanded a relative resolution — everything else resolves in the global
 * order, whose nearest-first basename rule already prefers the neighbour a
 * relative link would have picked. */
function viaOf(target: string): LinkVia {
  return target.startsWith('./') || target.startsWith('../') ? 'md' : 'wiki';
}

// ---------------------------------------------------------------------------
// Rewrite after rename/move (spec 13 §7)
// ---------------------------------------------------------------------------

export interface LinkUpdateEntry {
  id: string;
  name: string;
  path: string;
  version: number;
}

export interface LinkUpdateResult {
  updated: LinkUpdateEntry[];
  skipped: LinkUpdateEntry[];
}

interface RewriteFileRow {
  id: string;
  parent_id: string | null;
  name: string;
  content: string | null;
  content_hash: string | null;
  version: number;
}

/** Replace the old text of one written link with its new text inside the
 * parsed tree; returns whether anything changed. The new text keeps the
 * written shape: a path stays a path, a bare name stays a bare name, a
 * relative href stays relative — only the parts the rename/move moved
 * change. Aliases, headings outside the moved part and every surrounding
 * byte stay as written. */
function rewriteTree(
  blockNode: VaultBlock['node'],
  matches: (written: WrittenLink) => string | null,
): boolean {
  let changed = false;
  const rewriteInline = (nodes: VaultInlineNode[]): void => {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      if (node.type === 'wikiLink') {
        const next = matches({ target: node.target, anchor: node.heading ?? null, via: 'wiki' });
        if (next !== null && next !== node.target) {
          nodes[i] = { ...node, target: next };
          delete (nodes[i] as { raw?: string }).raw;
          changed = true;
        }
      } else if (node.type === 'embed') {
        const { path, anchor } = splitFragment(node.target);
        const next = matches({ target: path, anchor, via: 'embed' });
        if (next !== null) {
          const rewritten = next + (anchor !== null ? `#${anchor}` : '');
          if (rewritten !== node.target) {
            nodes[i] = { ...node, target: rewritten };
            delete (nodes[i] as { raw?: string }).raw;
            changed = true;
          }
        }
      } else if (node.type === 'image') {
        const { path, anchor } = splitFragment(node.url);
        if (isRelative(path)) {
          const next = matches({ target: decodeTarget(path), anchor, via: 'image' });
          if (next !== null) {
            const rewritten = encodeText(next) + (anchor !== null ? `#${anchor}` : '');
            if (rewritten !== node.url) {
              nodes[i] = { ...node, url: rewritten };
              delete (nodes[i] as { raw?: string }).raw;
              changed = true;
            }
          }
        }
      } else if (node.type === 'text' && node.marks?.some((mark) => mark.type === 'link')) {
        const run = node as VaultTextRun;
        let marksChanged = false;
        const marks = (run.marks ?? []).map((mark) => {
          if (mark.type !== 'link' || mark.href === undefined) {
            return mark;
          }
          const { path, anchor } = splitFragment(mark.href);
          if (!isRelative(path)) {
            return mark;
          }
          const next = matches({ target: decodeTarget(path), anchor, via: 'md' });
          if (next === null) {
            return mark;
          }
          const rewritten = encodeText(next) + (anchor !== null ? `#${anchor}` : '');
          if (rewritten !== mark.href) {
            marksChanged = true;
            return { ...mark, href: rewritten };
          }
          return mark;
        });
        if (marksChanged) {
          nodes[i] = { ...run, marks };
          delete (nodes[i] as { raw?: string }).raw;
          changed = true;
        }
      }
    }
  };
  const walk = (node: VaultBlock['node']): void => {
    switch (node.type) {
      case 'paragraph':
      case 'heading':
        rewriteInline(node.content);
        break;
      case 'blockquote':
      case 'callout':
        for (const child of node.content) {
          walk(child);
        }
        break;
      case 'bulletList':
      case 'orderedList':
        for (const item of node.items) {
          for (const child of item.content) {
            walk(child);
          }
        }
        break;
      case 'table':
        for (const cell of node.header) {
          rewriteInline(cell);
        }
        for (const row of node.rows) {
          for (const cell of row) {
            rewriteInline(cell);
          }
        }
        break;
      case 'image': {
        // a block-level image node is rewritten on the spot (the clone owns it)
        const { path, anchor } = splitFragment(node.url);
        if (isRelative(path)) {
          const next = matches({ target: decodeTarget(path), anchor, via: 'image' });
          if (next !== null) {
            const rewritten = encodeText(next) + (anchor !== null ? `#${anchor}` : '');
            if (rewritten !== node.url) {
              node.url = rewritten;
              changed = true;
            }
          }
        }
        break;
      }
      default:
        break;
    }
  };
  walk(blockNode);
  return changed;
}

/** Re-encode spaces in a rewritten href the way Markdown link destinations
 * must be written; wiki targets are plain text and stay untouched. */
function encodeText(value: string): string {
  return value.replace(/ /g, '%20');
}

/**
 * The new written form of one link whose target node moved. Markdown links
 * and images are relative by definition, so their href is recomputed from
 * the linking file's current folder; wiki targets keep the shape the author
 * chose — a path stays a path, a bare name stays a bare name — and the
 * `.md` spelling the author wrote is kept either way.
 */
function newTextFor(written: WrittenLink, targetPath: string, sourceFolderPath: string): string {
  const hadMd = written.target.toLowerCase().endsWith('.md');
  const withExtension = hadMd || written.via === 'md' || written.via === 'image';
  if (written.via === 'md' || written.via === 'image') {
    const rel = relativeFrom(sourceFolderPath, targetPath);
    const prefixed = written.target.startsWith('./') && !rel.startsWith('..') ? `./${rel}` : rel;
    return withExtension ? prefixed : stripMd(prefixed);
  }
  if (written.target.includes('/')) {
    return withExtension ? targetPath : stripMd(targetPath);
  }
  return withExtension ? basenameOf(targetPath) : stripMd(basenameOf(targetPath));
}

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function stripMd(path: string): string {
  return path.toLowerCase().endsWith('.md') ? path.slice(0, -3) : path;
}

/** The relative path from a folder to a file path, `../`-style. */
function relativeFrom(folderPath: string, targetPath: string): string {
  const folder = pathSegments(folderPath).map((part) => part.toLowerCase());
  const target = pathSegments(targetPath);
  let common = 0;
  while (
    common < folder.length &&
    common < target.length - 1 &&
    folder[common] === target[common]!.toLowerCase()
  ) {
    common += 1;
  }
  const up = folder.length - common;
  const down = target.slice(common);
  return [...Array<string>(up).fill('..'), ...down].join('/');
}

/**
 * Rewrite the link text of every live file that points into `affected`
 * (the renamed/moved node and its subtree), through the V2 library so only
 * the link spans change. Each changed file gets a version by the acting
 * user; files the actor may not write (protected folders for a non-admin)
 * are left untouched and listed in the answer. Runs inside the caller's
 * transaction, AFTER the node update, and reresolves the vault at the end.
 */
export async function applyLinkUpdates(
  ctx: { user: { id: string } | null; source: 'ui' | 'mcp' | 'import'; tokenName: string | null },
  db: VaultDb,
  vaultId: string,
  affected: Set<string>,
  role: ObjectRole,
  now: number,
): Promise<LinkUpdateResult> {
  const result: LinkUpdateResult = { updated: [], skipped: [] };
  if (affected.size === 0) {
    return result;
  }
  const rows = await db
    .selectFrom('vault_links')
    .select(['id', 'from_node_id', 'target_node_id', 'target_path', 'anchor'])
    .where('target_node_id', 'in', [...affected])
    .execute();
  await reresolveVaultLinks(db, vaultId);
  if (rows.length === 0) {
    return result;
  }
  const index = await buildVaultIndex(db, vaultId);
  const byFile = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = byFile.get(row.from_node_id) ?? [];
    list.push(row);
    byFile.set(row.from_node_id, list);
  }
  for (const [fileId, fileRows] of byFile) {
    const file = await db
      .selectFrom('vault_nodes')
      .select([
        'id',
        'parent_id',
        'kind',
        'name',
        'content',
        'content_hash',
        'version',
        'deleted_at',
      ])
      .where('id', '=', fileId)
      .executeTakeFirst();
    if (
      file === undefined ||
      file.kind !== 'file' ||
      file.deleted_at !== null ||
      file.content === null
    ) {
      continue;
    }
    const sourceFolder =
      file.parent_id === null ? '' : (index.nodes.get(file.parent_id)?.path ?? '');
    if (role !== 'admin' && (await chainProtected(db, vaultId, file.parent_id))) {
      const path =
        file.parent_id === null
          ? file.name
          : `${index.nodes.get(file.parent_id)?.path ?? ''}/${file.name}`;
      // the link rows of the unreadable file stay as written: they still
      // name the node (reresolveVaultLinks keeps a binding whose node is
      // alive even when the path grew stale), so the backlink survives and
      // an admin heals the bytes on the next write into the folder
      result.skipped.push({ id: file.id, name: file.name, path, version: file.version });
      continue;
    }
    const doc: VaultSourceDoc = parseVaultMarkdown(file.content);
    const wanted = new Map<string, string>();
    for (const row of fileRows) {
      const targetNode =
        row.target_node_id === null ? undefined : index.nodes.get(row.target_node_id);
      if (targetNode === undefined) {
        continue;
      }
      for (const via of ['wiki', 'embed', 'md', 'image'] as const) {
        const written: WrittenLink = { target: row.target_path, anchor: row.anchor, via };
        const next = newTextFor(written, targetNode.path, sourceFolder);
        wanted.set(`${via}\u0000${row.target_path}\u0000${row.anchor ?? ''}`, next);
      }
    }
    const matches = (written: WrittenLink): string | null =>
      wanted.get(`${written.via}\u0000${written.target}\u0000${written.anchor ?? ''}`) ?? null;
    let changed = false;
    const blocks = doc.blocks.map((block) => {
      const clone: VaultBlock = { ...block, node: structuredClone(block.node) };
      if (rewriteTree(clone.node, matches)) {
        changed = true;
      }
      return clone;
    });
    if (!changed) {
      continue;
    }
    const newContent = serializeVaultMarkdown(file.content, doc, {
      blocks: blocks.map((block) => ({ id: block.id, node: block.node })),
    });
    if (newContent === file.content) {
      continue;
    }
    const latest = await latestFileVersionRow(db, file.id);
    const newVersion = latest !== undefined ? latest.version + 1 : file.version + 1;
    const hash = sha256Hex(newContent);
    const update = await db
      .updateTable('vault_nodes')
      .set({
        content: newContent,
        content_hash: hash,
        size: utf8ByteLength(newContent),
        version: newVersion,
        updated_at: now,
        updated_by: ctx.user!.id,
      })
      .where('id', '=', file.id)
      .where('content_hash', '=', file.content_hash)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (Number(update.numUpdatedRows) === 0) {
      // a concurrent write landed first: the file keeps its own text
      result.skipped.push({
        id: file.id,
        name: file.name,
        path: sourceFolder === '' ? file.name : `${sourceFolder}/${file.name}`,
        version: file.version,
      });
      continue;
    }
    await insertFileVersion(db, {
      nodeId: file.id,
      version: newVersion,
      content: newContent,
      authorId: ctx.user!.id,
      source: ctx.source,
      tokenName: ctx.tokenName,
      now,
    });
    await syncFileLinks(db, file.id, newContent, { now, userId: ctx.user!.id });
    result.updated.push({
      id: file.id,
      name: file.name,
      path: sourceFolder === '' ? file.name : `${sourceFolder}/${file.name}`,
      version: newVersion,
    });
  }
  await reresolveVaultLinks(db, vaultId);
  return result;
}

/** Collect the ids of a node and its whole live subtree (cycle-safe). */
export async function subtreeIds(
  db: VaultDb,
  vaultId: string,
  nodeId: string,
): Promise<Set<string>> {
  const ids = new Set<string>([nodeId]);
  let frontier = [nodeId];
  const seen = new Set<string>([nodeId]);
  while (frontier.length > 0) {
    const rows = await db
      .selectFrom('vault_nodes')
      .select('id')
      .where('vault_id', '=', vaultId)
      .where('deleted_at', 'is', null)
      .where('parent_id', 'in', frontier)
      .execute();
    const next: string[] = [];
    for (const row of rows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        ids.add(row.id);
        next.push(row.id);
      }
    }
    frontier = next;
  }
  return ids;
}

// ---------------------------------------------------------------------------
// vaults.backlinks / vaults.broken_links
// ---------------------------------------------------------------------------

const idSchema = z.string().min(1).max(64);

export const vaultsBacklinksService = defineService({
  name: 'vaults.backlinks',
  description:
    'Lists the live files whose links resolve to one node of the vault, with the link text as written. Needs reader on the vault (spec 13 §7).',
  input: z.object({ id: idSchema, nodeId: idSchema }),
  output: z.object({
    links: z.array(
      z.object({
        fileId: z.string(),
        name: z.string(),
        path: z.string(),
        targetPath: z.string(),
        anchor: z.string().nullable(),
      }),
    ),
  }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'GET', path: '/api/vaults/:id/nodes/:nodeId/backlinks' },
  mcp: false,
  mcpReason: 'path-based twin exposed as MCP tool vault_backlinks',
  handler: async (ctx, { id, nodeId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db = scoped(ctx.db, tenantId);
    const vault = await liveVaultRow(db, id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    await requireVaultRole(ctx, vault.id, 'reader');
    const target = await liveNodeRow(db, vault.id, nodeId);
    if (target === undefined) {
      throw new NotFoundError();
    }
    await reresolveVaultLinks(db, vault.id);
    const linkRows = await db
      .selectFrom('vault_links')
      .select(['from_node_id', 'target_path', 'anchor'])
      .where('target_node_id', '=', nodeId)
      .execute();
    const index = await buildVaultIndex(db, vault.id);
    const links: {
      fileId: string;
      name: string;
      path: string;
      targetPath: string;
      anchor: string | null;
    }[] = [];
    for (const row of linkRows) {
      const src = index.nodes.get(row.from_node_id);
      if (src === undefined || src.kind !== 'file') {
        continue; // source trashed or purged — the index only knows live nodes
      }
      links.push({
        fileId: src.id,
        name: src.name,
        path: src.path,
        targetPath: row.target_path,
        anchor: row.anchor,
      });
    }
    return { links };
  },
});

export const vaultsBrokenLinksService = defineService({
  name: 'vaults.broken_links',
  description:
    'Lists the links of live vault files that currently resolve to no live file or attachment — deleted or never-existing targets count as broken (spec 13 §7/§8). Needs reader on the vault.',
  input: z.object({ id: idSchema }),
  output: z.object({
    links: z.array(
      z.object({
        fileId: z.string(),
        filePath: z.string(),
        targetPath: z.string(),
        anchor: z.string().nullable(),
      }),
    ),
  }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'GET', path: '/api/vaults/:id/broken-links' },
  mcp: false,
  mcpReason: 'maintenance view stays in the web UI',
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db = scoped(ctx.db, tenantId);
    const vault = await liveVaultRow(db, id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    await requireVaultRole(ctx, vault.id, 'reader');
    await reresolveVaultLinks(db, vault.id);
    const linkRows = await db
      .selectFrom('vault_links')
      .select(['from_node_id', 'target_path', 'anchor'])
      .where('target_node_id', 'is', null)
      .execute();
    const index = await buildVaultIndex(db, vault.id);
    const links: { fileId: string; filePath: string; targetPath: string; anchor: string | null }[] =
      [];
    for (const row of linkRows) {
      const src = index.nodes.get(row.from_node_id);
      if (src === undefined || src.kind !== 'file') {
        continue;
      }
      links.push({
        fileId: src.id,
        filePath: src.path,
        targetPath: row.target_path,
        anchor: row.anchor,
      });
    }
    return { links };
  },
});

/** Link services registered with every instance (card V3b). */
export const vaultLinkServices = [vaultsBacklinksService, vaultsBrokenLinksService];
