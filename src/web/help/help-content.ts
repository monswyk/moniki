import type { JSONContent } from '@tiptap/core';
import { markdownToDoc } from '../../shared/markdown';

/**
 * Bundled help content (card E4). Every `help/<lang>/*.md` file of the
 * repository is inlined into the web bundle at build time — reading the
 * help never touches the network. English is the core language (spec 07);
 * the other language folders are the add-on texts. An unknown language
 * falls back to English exactly like the UI locale resolution does.
 */
const rawHelp = import.meta.glob('../../../help/*/*.md', {
  eager: true,
  query: '?raw',
  import: 'default',
}) as Record<string, string>;

/** One heading of a help file, with the anchor id it carries in the DOM. */
export interface HelpSection {
  level: number;
  title: string;
  slug: string;
}

/** One help file rendered for the reader. */
export interface HelpDoc {
  file: string;
  title: string;
  /** TipTap document with the heading `blockId`s rewritten to the slugs. */
  doc: JSONContent;
  /** All headings of the file in reading order (the table of contents). */
  sections: HelpSection[];
  /** The table-of-entries used by the search: text per heading section. */
  entries: HelpIndexEntry[];
}

export interface HelpIndexEntry {
  slug: string;
  docTitle: string;
  title: string;
  level: number;
  /** Lower-cased body text under the heading (without markup noise). */
  text: string;
}

export interface HelpBundle {
  /** The language actually rendered (never an unavailable one). */
  language: string;
  docs: HelpDoc[];
}

function languageOf(path: string): string | null {
  const match = path.match(/\/help\/([^/]+)\/[^/]+\.md$/u);
  return match?.[1] ?? null;
}

function fileOf(path: string): string {
  return path.split('/').pop() ?? path;
}

/** Languages that have at least one bundled help file, alphabetically. */
export function helpLanguages(): string[] {
  const languages = new Set<string>();
  for (const path of Object.keys(rawHelp)) {
    const language = languageOf(path);
    if (language !== null) {
      languages.add(language);
    }
  }
  return [...languages].sort();
}

/** Lower-case ASCII anchor for a heading text; accents are folded away. */
export function slugify(heading: string): string {
  const folded = heading
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return folded === '' ? 'section' : folded;
}

interface ParsedHeading {
  level: number;
  title: string;
  slug: string;
}

/** Headings outside fenced code blocks, with collision-free slugs. */
function parseHeadings(markdown: string): ParsedHeading[] {
  const used = new Map<string, number>();
  const headings: ParsedHeading[] = [];
  let fence = false;
  for (const line of markdown.split('\n')) {
    if (/^```/u.test(line.trim())) {
      fence = !fence;
      continue;
    }
    if (fence) {
      continue;
    }
    const match = line.match(/^(#{1,6})\s+(.+)$/u);
    if (match === null) {
      continue;
    }
    const level = (match[1] ?? '').length;
    const title = (match[2] ?? '').trim();
    const base = slugify(title);
    const seen = (used.get(base) ?? 0) + 1;
    used.set(base, seen);
    headings.push({ level, title, slug: seen === 1 ? base : `${base}-${String(seen)}` });
  }
  return headings;
}

/** Rewrites the `blockId` of every heading node in document order to the
 * slugs, so `headingAnchorIds` renders exactly the table-of-contents ids. */
function applyHeadingIds(doc: JSONContent, slugs: string[]): JSONContent {
  let index = 0;
  function walk(node: JSONContent): JSONContent {
    if (node.type === 'heading') {
      const slug = slugs[index] ?? '';
      index += 1;
      return { ...node, attrs: { ...node.attrs, blockId: slug } };
    }
    if (Array.isArray(node.content)) {
      return { ...node, content: node.content.map(walk) };
    }
    return node;
  }
  return walk(doc);
}

/** Plain searchable text of the body lines under one heading. */
function plainText(lines: string[]): string {
  return lines
    .join(' ')
    .replace(/```[^\s]*|```/gu, ' ')
    .replace(/[#>*_`~|[\]()]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();
}

function buildDoc(path: string): HelpDoc {
  const markdown = rawHelp[path] ?? '';
  const file = fileOf(path);
  const headings = parseHeadings(markdown);
  const title = headings.find((heading) => heading.level === 1)?.title ?? file;
  const doc = applyHeadingIds(
    markdownToDoc(markdown),
    headings.map((heading) => heading.slug),
  );

  const entries: HelpIndexEntry[] = [];
  const lines = markdown.split('\n');
  let current: HelpIndexEntry | null = null;
  let body: string[] = [];
  let fence = false;
  for (const line of lines) {
    if (/^```/u.test(line.trim())) {
      fence = !fence;
      continue;
    }
    const heading = !fence ? line.match(/^(#{1,6})\s+(.+)$/u) : null;
    if (heading !== null) {
      if (current !== null) {
        current.text = plainText(body);
      }
      const level = (heading[1] ?? '').length;
      const headingTitle = (heading[2] ?? '').trim();
      const found = headings.find((candidate) => candidate.title === headingTitle);
      current = {
        slug: found?.slug ?? slugify(headingTitle),
        docTitle: title,
        title: headingTitle,
        level,
        text: '',
      };
      body = [];
      entries.push(current);
      continue;
    }
    if (current !== null) {
      body.push(line);
    }
  }
  if (current !== null) {
    current.text = plainText(body);
  }
  return { file, title, doc, sections: headings, entries };
}

/**
 * Renders the help bundle for `language` — that language's files when the
 * folder exists, the English core bundle otherwise (the spec 07 fallback).
 * Files sort by their numeric filename prefix, which is the table-of-
 * contents order.
 */
export function buildHelpBundle(language: string): HelpBundle {
  const wanted = (language.split(/[-_]/u)[0] ?? 'en').toLowerCase();
  const resolved = helpLanguages().includes(wanted) ? wanted : 'en';
  const paths = Object.keys(rawHelp)
    .filter((path) => languageOf(path) === resolved)
    .sort((a, b) => fileOf(a).localeCompare(fileOf(b)));
  return { language: resolved, docs: paths.map(buildDoc) };
}

/** All TOC entries of a bundle in reading order. */
export function helpToc(bundle: HelpBundle): HelpIndexEntry[] {
  return bundle.docs.flatMap((doc) => doc.entries);
}

/** Search within the help: sections whose title or body contains the query. */
export function searchHelp(bundle: HelpBundle, query: string, limit = 30): HelpIndexEntry[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') {
    return [];
  }
  const hits: HelpIndexEntry[] = [];
  for (const entry of helpToc(bundle)) {
    if (entry.title.toLowerCase().includes(needle) || entry.text.includes(needle)) {
      hits.push(entry);
      if (hits.length >= limit) {
        break;
      }
    }
  }
  return hits;
}
