import { useEffect, useMemo, useState } from 'react';
import type { JSONContent } from '@tiptap/core';
import { EditorContent, ReactNodeViewRenderer, useEditor } from '@tiptap/react';
import { coreExtensions } from '../../shared/editor/extensions';
import { emptyDoc, validateDoc } from '../../shared/editor/schema';
import {
  collectCodeLanguages,
  ensureLanguagesForDocument,
  isLanguageLoaded,
} from '../../shared/editor/code-languages';
import { TocNodeView } from '../editor/toc-node-view';
import { MermaidNodeView } from '../editor/mermaid-node-view';
import { BpmnNodeView } from '../editor/bpmn-node-view';
import { CodeBlockNodeView } from '../editor/code-block-node-view';

/** One stable extension list for every read view; headings render their
 * blockId as the anchor id (card 19). Card 26 joins the views that the read
 * side needs too: the toc list, the rendered mermaid diagram and the copy
 * button on code blocks. Card D7 adds the bpmn-js diagram view. */
const viewExtensions = coreExtensions({
  headingAnchorIds: true,
  tocNodeView: ReactNodeViewRenderer(TocNodeView),
  mermaidNodeView: ReactNodeViewRenderer(MermaidNodeView),
  bpmnNodeView: ReactNodeViewRenderer(BpmnNodeView),
  codeBlockNodeView: ReactNodeViewRenderer(CodeBlockNodeView),
});

/**
 * Renders a page's published `content_json` read-only (card 19): a TipTap
 * editor with `editable: false`, so code highlighting arrives through the
 * same lowlight decorations the editing card will use and headings carry
 * their `blockId` as anchor id. A document that does not validate against
 * the schema (rows stored before server validation existed) renders
 * nothing — the page keeps its structure instead of crashing.
 *
 * Card 26 adds the on-demand lowlight grammars: a document that references
 * languages beyond the `common` set renders only after those grammars
 * arrived, because the lowlight plugin recomputes its decorations on
 * document changes only.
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

  // Grammars still missing for this document. `ensuredJson` only re-runs
  // this computation after the async registration completed.
  const [ensuredJson, setEnsuredJson] = useState<string | null>(null);
  const missing = useMemo(
    () =>
      doc === null
        ? []
        : collectCodeLanguages(doc).filter((language) => !isLanguageLoaded(language)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ensuredJson is the invalidation signal for the loaded-grammar state, not a data input
    [doc, ensuredJson],
  );
  useEffect(() => {
    if (doc === null || missing.length === 0) {
      return;
    }
    let active = true;
    void ensureLanguagesForDocument(missing).then(() => {
      if (active) {
        setEnsuredJson(contentJson);
      }
    });
    return () => {
      active = false;
    };
  }, [doc, missing, contentJson]);

  // Ready once nothing is missing — or once the ensure pass for this exact
  // document ran: languages without a shipped grammar (the lowlight
  // detector's job) count as missing forever and must not blank the view.
  const ready = missing.length === 0 || ensuredJson === contentJson;
  const editor = useEditor(
    {
      editable: false,
      autofocus: false,
      extensions: viewExtensions,
      content: ready && doc !== null ? doc : emptyDoc(),
    },
    [contentJson, ready],
  );
  if (doc === null || !ready) {
    return null;
  }
  return (
    <div className="page-content">
      <EditorContent editor={editor} />
    </div>
  );
}
