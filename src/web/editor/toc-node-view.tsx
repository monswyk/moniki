import { NodeViewWrapper, type ReactNodeViewProps } from '@tiptap/react';
import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import type { Node } from '@tiptap/pm/model';
import { HEADING_LEVELS } from '../../shared/editor/extensions.js';

/**
 * Table of contents node view (card 26). The node stores nothing but its
 * `blockId`; this view derives the list from the current document on every
 * document change — in the editor via the `update` event, in the read view
 * from the static document — and links each entry to the heading's
 * `blockId` anchor (`PageContent` renders `id="<blockId>"` on headings).
 */

export interface HeadingEntry {
  id: string;
  level: number;
  label: string;
}

export interface TocBranch {
  entry: HeadingEntry;
  children: TocBranch[];
}

/** Headings 1–4 with a blockId and non-empty text, in document order. */
export function collectTocHeadings(doc: Node): HeadingEntry[] {
  const entries: HeadingEntry[] = [];
  doc.descendants((node) => {
    if (node.type.name === 'heading') {
      const level = typeof node.attrs['level'] === 'number' ? node.attrs['level'] : 0;
      const blockId = node.attrs['blockId'];
      const label = node.textContent.trim();
      if (
        (HEADING_LEVELS as readonly number[]).includes(level) &&
        typeof blockId === 'string' &&
        blockId !== '' &&
        label !== ''
      ) {
        entries.push({ id: blockId, level, label });
      }
    }
    return true;
  });
  return entries;
}

/** Nest the flat list by heading level (a skipped level attaches to the
 * nearest shallower heading above it). */
export function nestTocEntries(entries: HeadingEntry[]): TocBranch[] {
  const roots: TocBranch[] = [];
  const stack: TocBranch[] = [];
  for (const entry of entries) {
    const branch: TocBranch = { entry, children: [] };
    while (stack.length > 0 && (stack[stack.length - 1]?.entry.level ?? 0) >= entry.level) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(branch);
    } else {
      stack[stack.length - 1]?.children.push(branch);
    }
    stack.push(branch);
  }
  return roots;
}

function renderBranches(branches: TocBranch[], level: number): JSX.Element {
  return (
    <ul className={`editor-toc__list editor-toc__list--level-${level}`}>
      {branches.map((branch) => (
        <li key={branch.entry.id} className="editor-toc__item">
          <a className="editor-toc__link" href={`#${branch.entry.id}`}>
            {branch.entry.label}
          </a>
          {branch.children.length > 0 ? renderBranches(branch.children, level + 1) : null}
        </li>
      ))}
    </ul>
  );
}

export function TocNodeView({ node, editor }: ReactNodeViewProps): JSX.Element {
  const [doc, setDoc] = useState(editor.state.doc);
  useEffect(() => {
    const sync = (): void => setDoc(editor.state.doc);
    editor.on('update', sync);
    return () => {
      editor.off('update', sync);
    };
  }, [editor]);

  // The node view of a replaced atom remounts with the new node; tracking
  // `node` in the deps keeps a doc snapshot from going stale.
  useEffect(() => setDoc(editor.state.doc), [node, editor]);

  const branches = nestTocEntries(collectTocHeadings(doc));
  return (
    <NodeViewWrapper className="editor-toc">
      {branches.length > 0 ? renderBranches(branches, 1) : null}
    </NodeViewWrapper>
  );
}
