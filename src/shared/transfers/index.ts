/**
 * Pure conversion helpers for the space<->vault transfer (card V10,
 * docs/spec/13 §10). The server services own roles, transactions and
 * storage; everything that can be decided from text or a document alone
 * lives here so it is unit-testable without a database.
 *
 * Both directions deliberately reuse the proven converters instead of
 * inventing a second Markdown dialect: page -> vault runs the shared
 * `docToMarkdown` of spec 08 after a document pre-pass (columns stacked,
 * images rewritten to embed placeholders), vault file -> wiki pre-processes
 * the source text (frontmatter dropped, raw blocks fenced, `[[…]]`
 * resolved to routes) and then runs the shared `markdownToDoc`.
 */

import type { JSONContent } from '@tiptap/core';
import { parseVaultMarkdown } from '../vault-markdown/index.js';

/** Placeholder scheme of an image whose attachment still has to be copied
 * into the target page (server replaces it with `moniki://attachment/<id>`
 * once the attachment row exists). */
export const VAULT_EMBED_PREFIX = 'vault-embed:';
/** Placeholder scheme of a vault attachment embed that must become a newly
 * copied page attachment (keyed by the vault node id). */
export const VAULT_EMBED_NODE_PREFIX = 'vault-embed-node:';

/** A `[[target]]`/`![[target]]` resolved by the caller (the server knows the
 * vault index; this module only writes the replacement). */
export interface VaultLinkReplacement {
  /** Markdown link target — a wiki route or an embed placeholder scheme. */
  href: string;
  /** True renders `![alt](href)`, false renders `[alt](href)`. */
  embed: boolean;
  /** Link text / alt: the alias, else the target name. */
  alt: string;
}

/** What a page document forces the converter to change or drop
 * (docs/spec/13 §10: the check run names exactly these points). */
export interface WikiFeatureCounts {
  /** Block images — they become vault files next to the Markdown file. */
  images: number;
  /** Attachment blocks — same, linked as plain Markdown links. */
  attachments: number;
  /** Two-column blocks — they stack one below the other. */
  columns: number;
  /** Tables containing a `colspan`/`rowspan` cell — merged cells split. */
  mergedCells: number;
  /** Inline-comment marks — inline comments cannot survive Markdown. */
  inlineComments: number;
  /** Links pointing at other wiki pages — they keep the page address. */
  pageLinks: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Counts the constructs the page -> vault conversion changes or loses. */
export function countWikiFeatures(doc: JSONContent): WikiFeatureCounts {
  const counts: WikiFeatureCounts = {
    images: 0,
    attachments: 0,
    columns: 0,
    mergedCells: 0,
    inlineComments: 0,
    pageLinks: 0,
  };
  const walkInline = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) {
      return;
    }
    for (const node of nodes) {
      if (!isRecord(node)) {
        continue;
      }
      if (Array.isArray(node['marks'])) {
        for (const mark of node['marks']) {
          if (!isRecord(mark)) {
            continue;
          }
          if (mark['type'] === 'commentAnchor') {
            counts.inlineComments += 1;
          }
          if (mark['type'] === 'link') {
            const href = String(isRecord(mark['attrs']) ? (mark['attrs']['href'] ?? '') : '');
            if (href.startsWith('moniki://page/') || /^\/t\/[^/]+\/page\//.test(href)) {
              counts.pageLinks += 1;
            }
          }
        }
      }
    }
  };
  const hasMergedCell = (nodes: unknown): boolean => {
    if (!Array.isArray(nodes)) {
      return false;
    }
    for (const node of nodes) {
      if (!isRecord(node)) {
        continue;
      }
      const attrs = isRecord(node['attrs']) ? node['attrs'] : {};
      if (Number(attrs['colspan'] ?? 1) > 1 || Number(attrs['rowspan'] ?? 1) > 1) {
        return true;
      }
      if (hasMergedCell(node['content'])) {
        return true;
      }
    }
    return false;
  };
  const walkBlock = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) {
      return;
    }
    for (const node of nodes) {
      if (!isRecord(node)) {
        continue;
      }
      switch (node['type']) {
        case 'image':
          counts.images += 1;
          break;
        case 'attachment':
          counts.attachments += 1;
          break;
        case 'columns':
          counts.columns += 1;
          break;
        case 'table':
          if (hasMergedCell(node['content'])) {
            counts.mergedCells += 1;
          }
          break;
        default:
          break;
      }
      walkInline(node['content']);
      walkBlock(node['content']);
    }
  };
  walkBlock([doc]);
  return counts;
}

/** Stacks every `columns` block: its columns' children follow each other in
 * reading order (card V10: "two columns one below the other"). */
export function stackColumns(doc: JSONContent): JSONContent {
  const mapBlocks = (nodes: unknown): JSONContent[] => {
    const out: JSONContent[] = [];
    if (!Array.isArray(nodes)) {
      return out;
    }
    for (const node of nodes) {
      if (!isRecord(node)) {
        continue;
      }
      const record = node as JSONContent & Record<string, unknown>;
      if (record.type === 'columns') {
        for (const column of record.content ?? []) {
          if (isRecord(column) && column.type === 'column') {
            out.push(...mapBlocks(column.content));
          } else {
            out.push(...mapBlocks([column]));
          }
        }
        continue;
      }
      if (record.content !== undefined) {
        out.push({ ...record, content: mapBlocks(record.content) } as JSONContent);
      } else {
        out.push(record);
      }
    }
    return out;
  };
  return { ...doc, content: mapBlocks(doc.content) } as JSONContent;
}

/** Names an image node's src as an embed placeholder keyed by the vault file
 * name the attachment will get (page -> vault, card V10 task 3). */
export function tagImageEmbeds(
  doc: JSONContent,
  nameOf: (attachmentId: string) => string | null,
): JSONContent {
  const mapBlocks = (nodes: unknown): JSONContent[] => {
    const out: JSONContent[] = [];
    if (!Array.isArray(nodes)) {
      return out;
    }
    for (const node of nodes) {
      if (!isRecord(node)) {
        continue;
      }
      const record = node as JSONContent & Record<string, unknown>;
      if (record.type === 'image') {
        const attachmentId = String(
          isRecord(record.attrs) ? (record.attrs['attachmentId'] ?? '') : '',
        );
        const name = attachmentId === '' ? null : nameOf(attachmentId);
        if (name !== null) {
          out.push({
            ...record,
            attrs: {
              ...(isRecord(record.attrs) ? record.attrs : {}),
              src: VAULT_EMBED_PREFIX + encodeURIComponent(name),
            },
          } as JSONContent);
          continue;
        }
        out.push(record);
        continue;
      }
      if (record.content !== undefined) {
        out.push({ ...record, content: mapBlocks(record.content) } as JSONContent);
      } else {
        out.push(record);
      }
    }
    return out;
  };
  return { ...doc, content: mapBlocks(doc.content) } as JSONContent;
}

/** One `[[…]]`/`![[…]]` occurrence inside a block source. */
const WIKI_LINK = /(!?)\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g;

/** Pre-pass of vault file -> wiki (card V10 task 2):
 * - frontmatter is dropped (it is page metadata, not page content),
 * - every `raw` block becomes a fenced code block (what the vault model
 *   cannot carry becomes code, never silence),
 * - `[[…]]`/`![[…]]` run through `resolve`; unresolved targets stay as they
 *   were written (plain text in the wiki, listed by the check run). */
export function prepareVaultMarkdown(
  text: string,
  resolve: (target: string, embed: boolean) => VaultLinkReplacement | null,
): {
  markdown: string;
  frontmatter: boolean;
  rawBlocks: number;
  links: number;
  unresolved: string[];
} {
  const doc = parseVaultMarkdown(text);
  const blocks = doc.blocks;
  let rawBlocks = 0;
  let links = 0;
  const unresolved: string[] = [];
  let out = '';
  if (doc.frontmatter === undefined) {
    out += blocks.length > 0 ? text.slice(0, blocks[0]!.start) : text;
  } else {
    const leading = blocks.length > 0 ? text.slice(0, blocks[0]!.start) : text;
    out += leading.slice(doc.frontmatter.raw.length);
  }
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]!;
    let body = block.raw;
    if (block.node.type === 'raw') {
      rawBlocks += 1;
      // A fence longer than any backtick run inside keeps the source intact.
      let longest = 0;
      for (const run of body.matchAll(/`+/g)) {
        longest = Math.max(longest, run[0]!.length);
      }
      const fence = '`'.repeat(Math.max(3, longest + 1));
      body = `${fence}\n${body.replace(/\n+$/, '')}\n${fence}`;
    } else if (block.node.type !== 'codeBlock') {
      body = body.replace(WIKI_LINK, (whole, bang: string, target: string, alias?: string) => {
        const embed = bang === '!';
        const replacement = resolve(target.trim(), embed);
        if (replacement === null) {
          unresolved.push(target.trim());
          return whole;
        }
        links += 1;
        const alt = (alias ?? target).trim();
        return replacement.embed
          ? `![${alt}](${replacement.href})`
          : `[${alt}](${replacement.href})`;
      });
    }
    out += body;
    out +=
      index + 1 < blocks.length
        ? text.slice(block.end, blocks[index + 1]!.start)
        : text.slice(block.end);
  }
  return {
    markdown: out,
    frontmatter: doc.frontmatter !== undefined,
    rawBlocks,
    links,
    unresolved,
  };
}

/** Post-pass of page -> vault (card V10 task 3): rewrites the Markdown the
 * shared converter produced so every reference names a vault object.
 * - `![cap](vault-embed:NAME)` → `![[NAME]]` (image became a vault file),
 * - `![alt](vault-embed-node:<vaultNodeId>)` is never produced here (that
 *   scheme belongs to the opposite direction), but unknown schemes stay.
 * - `[name](moniki://attachment/<id>)` → `[name](<vaultName>)`,
 * - page links (`moniki://page/<id>`, `/t/<key>/page/…`) → their address. */
export function vaultifyWikiMarkdown(
  markdown: string,
  hooks: {
    attachmentName: (attachmentId: string) => string | null;
    pageHref: (href: string) => string | null;
  },
): { markdown: string; embeds: number; attachments: number; pageLinks: number } {
  let embeds = 0;
  let attachments = 0;
  let pageLinks = 0;
  let out = markdown.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (whole, _alt: string, src: string) => {
    if (!src.startsWith(VAULT_EMBED_PREFIX)) {
      return whole;
    }
    embeds += 1;
    // The placeholder carried the name URI-encoded (names may hold spaces
    // and parentheses, which a Markdown link target cannot survive);
    // inside `![[…]]` the literal name is safe again.
    return `![[${decodeURIComponent(src.slice(VAULT_EMBED_PREFIX.length))}]]`;
  });
  out = out.replace(
    /\[([^\]]*)\]\((moniki:\/\/attachment\/([^)\s]+))\)/g,
    (whole, text, _href, id) => {
      const name = hooks.attachmentName(id);
      if (name === null) {
        return whole;
      }
      attachments += 1;
      // A vault name with spaces or parentheses needs percent-encoding to
      // stay a valid Markdown link target (spec 13 §2 allows those names).
      const encoded = name
        .replace(/%/g, '%25')
        .replace(/ /g, '%20')
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29');
      return `[${text}](${encoded})`;
    },
  );
  out = out.replace(
    /\[([^\]]*)\]\(((?:moniki:\/\/page\/|\/t\/[^/]+\/page\/)[^)\s]*)\)/g,
    (whole, text, href) => {
      const address = hooks.pageHref(href);
      if (address === null) {
        return whole;
      }
      pageLinks += 1;
      return `[${text}](${address})`;
    },
  );
  return { markdown: out, embeds, attachments, pageLinks };
}

/** Vault file names may not contain the path characters Obsidian and every
 * filesystem forbid; everything else of the page title survives. */
const VAULT_NAME_FORBIDDEN = [/[/\\:*?"<>|]/g, /[\u0000-\u001f]/g];

export function vaultFileNameFromTitle(title: string): string {
  let name = title;
  for (const pattern of VAULT_NAME_FORBIDDEN) {
    name = name.replace(pattern, ' ');
  }
  name = name.replace(/\s+/g, ' ').trim().replace(/^\.+/, '').trim();
  return name === '' ? 'page' : name;
}

/** The document title for vault file -> wiki: the first heading's text, or
 * null when the file has none (the caller falls back to the file name). */
export function firstHeadingTitle(doc: JSONContent): string | null {
  for (const node of doc.content ?? []) {
    if (isRecord(node) && node['type'] === 'heading') {
      const texts: string[] = [];
      const collect = (nodes: unknown): void => {
        if (!Array.isArray(nodes)) {
          return;
        }
        for (const child of nodes) {
          if (isRecord(child) && child['type'] === 'text' && typeof child['text'] === 'string') {
            texts.push(child['text']);
          } else if (isRecord(child)) {
            collect(child['content']);
          }
        }
      };
      collect(node['content']);
      const title = texts.join('').trim();
      return title === '' ? null : title;
    }
  }
  return null;
}
