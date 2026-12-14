import { useMemo } from 'react';
import type { JSONContent } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { coreExtensions } from '../../shared/editor/extensions';
import { emptyDoc, validateDoc } from '../../shared/editor/schema';

/** One stable extension list for every read view; headings render their
 * blockId as the anchor id (card 19). */
const viewExtensions = coreExtensions({ headingAnchorIds: true });

/**
 * Renders a page's published `content_json` read-only (card 19): a TipTap
 * editor with `editable: false`, so code highlighting arrives through the
 * same lowlight decorations the editing card will use and headings carry
 * their `blockId` as anchor id. A document that does not validate against
 * the schema (rows stored before server validation existed) renders
 * nothing — the page keeps its structure instead of crashing.
 */
export function PageContent({ contentJson }: { contentJson: string }) {
  const doc = useMemo<JSONContent | null>(() => {
    try {
      const parsed: unknown = JSON.parse(contentJson);
      validateDoc(parsed);
      return parsed as JSONContent;
    } catch {
      return null;
    }
  }, [contentJson]);
  const editor = useEditor(
    {
      editable: false,
      autofocus: false,
      extensions: viewExtensions,
      content: doc ?? emptyDoc(),
    },
    [contentJson],
  );
  if (doc === null) {
    return null;
  }
  return (
    <div className="page-content">
      <EditorContent editor={editor} />
    </div>
  );
}
