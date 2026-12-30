import { useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { Editor, Extensions, JSONContent } from '@tiptap/core';
import { Extension, InputRule } from '@tiptap/core';
import { EditorContent, ReactNodeViewRenderer, useEditor } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import Placeholder from '@tiptap/extension-placeholder';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { coreExtensions } from '../../shared/editor/extensions';
import { ensureBlockIds } from '../../shared/editor/blockId';
import { ImageNodeView } from './image-node-view';
import { MediaUpload, mediaUploadApi, type MediaUploadOptions } from './media-upload';
import { PasteCleanup } from './paste-clean';
import { FormatToolbar } from './format-toolbar';
import { VoiceInputButton } from './voice-input';
import { SlashMenu, type SlashMediaActions } from './slash-menu';
import { BubbleToolbar, applyLinkPrompt } from './toolbar';
import { TableMenu, shouldShowTableMenu } from './table-menu';
import { PanelMenu, shouldShowPanelMenu } from './panel-menu';
import { StatusNodeView } from './status-node-view';
import { TocNodeView } from './toc-node-view';
import { MermaidNodeView } from './mermaid-node-view';
import { BpmnNodeView } from './bpmn-node-view';
import { CodeBlockNodeView } from './code-block-node-view';
import { BlockDragHandle } from './block-drag';
import { ColumnsMenu, shouldShowColumnsMenu } from './columns-menu';
import { ColumnsNodeView } from './columns-node-view';

/**
 * The editable page editor (card 20, docs/spec/04). It composes the SHARED
 * extension set from `src/shared/editor/extensions.ts` — the read-only view
 * (card 19) renders with the same schema — and adds only web-side UX
 * extensions: placeholder, slash menu, Confluence-style shortcuts. The
 * bubble toolbar is a React overlay driven by the BubbleMenu plugin.
 *
 * Collaboration (cards 23–24) injects Yjs extensions through `extensions`
 * and will replace the local onChange/baseline flow; nothing here owns the
 * document lifecycle beyond the component.
 */

/** The toolbar only shows for a real text selection outside code blocks and
 * outside tables — inside a table the floating table menu owns that slot
 * (card 22), so one anchor never carries two popups. */
export function shouldShowToolbar({
  editor,
  from,
  to,
}: {
  editor: Editor;
  from: number;
  to: number;
}): boolean {
  return (
    editor.isEditable && from !== to && !editor.isActive('codeBlock') && !editor.isActive('table')
  );
}

/**
 * The full editor extension set. `injected` is the seam the collaboration
 * cards use for the Yjs bindings (docs/spec/04: realtime replaces the local
 * editing state) — kept last so collab extensions can override UX plugins.
 * `media` (card 22b) switches on the file paste/drop upload flow, the Image
 * and File slash entries and the image NodeView.
 */
export function pageEditorExtensions(
  t: TFunction,
  injected: Extensions = [],
  media?: MediaUploadOptions,
  collab = false,
  /** Card V8: the vault document reuses this setup with a narrower slash
   * menu (Markdown cannot carry two columns, merged cells, status pills or
   * file entries) and wider headings (1-6). Everything else — shortcuts,
   * paste cleanup, drag handle, code highlighting — is identical. */
  options?: {
    slashHidden?: readonly string[];
    headingLevels?: number[];
    slashMedia?: SlashMediaActions;
  },
): Extensions {
  const shortcuts = Extension.create({
    name: 'pageEditorShortcuts',
    addKeyboardShortcuts() {
      return {
        // Confluence set (card 20): Cmd/Ctrl+B/I/U ship with the mark
        // extensions, Cmd+Alt+1..4 with Heading; only the link prompt and
        // paragraph reset need explicit bindings.
        'Mod-k': ({ editor }) => applyLinkPrompt(editor, t),
        'Mod-Alt-0': () => this.editor.chain().focus().setParagraph().run(),
      };
    },
  });
  const taskShortcut = Extension.create({
    name: 'taskMarkdownShortcut',
    addInputRules() {
      return [
        // `[] ` / `[x] ` at the start of a paragraph starts a task item —
        // the markdown shortcut of card 20; `@tiptap/extension-task-item`
        // ships no input rule of its own.
        new InputRule({
          find: /^\[( |x|X)?\]\s$/,
          handler: ({ state, range, match, chain }) => {
            const $pos = state.doc.resolve(range.from);
            if ($pos.depth !== 1 || $pos.node(1).type.name !== 'paragraph') {
              return;
            }
            const nodeStart = $pos.before(1);
            const nodeEnd = nodeStart + $pos.node(1).nodeSize;
            const rest = state.doc.textBetween(range.to, $pos.end());
            const checked = match[1] === 'x' || match[1] === 'X';
            // Built from JSON so the schema validates the shape itself
            // (taskItem content is "paragraph block*" — start it with one).
            const list = state.schema.nodeFromJSON({
              type: 'taskList',
              content: [
                {
                  type: 'taskItem',
                  attrs: { checked },
                  content: [
                    {
                      type: 'paragraph',
                      content: rest.length > 0 ? [{ type: 'text', text: rest }] : [],
                    },
                  ],
                },
              ],
            });
            chain()
              .command(({ tr }) => tr.replaceWith(nodeStart, nodeEnd, list) && true)
              .run();
          },
        }),
      ];
    },
  });
  return [
    ...coreExtensions({
      // Card 22b: the editing surface renders images through the NodeView
      // (resize/align/caption); the read view stays on the figure HTML.
      imageNodeView: ReactNodeViewRenderer(ImageNodeView),
      // Card 25: the status pill opens its text/colour popover through a
      // NodeView; the read view stays on the plain pill HTML.
      statusNodeView: ReactNodeViewRenderer(StatusNodeView),
      // Card 26: the toc renders the live heading list, the mermaid node
      // the split editor, the code block the language picker.
      tocNodeView: ReactNodeViewRenderer(TocNodeView),
      mermaidNodeView: ReactNodeViewRenderer(MermaidNodeView),
      // Card D7: the bpmn node renders the bpmn-js viewer plus the split
      // source editor with debounced server validation.
      bpmnNodeView: ReactNodeViewRenderer(BpmnNodeView),
      codeBlockNodeView: ReactNodeViewRenderer(CodeBlockNodeView),
      // Card U3: the empty-column placeholder of the two columns block.
      columnsNodeView: ReactNodeViewRenderer(ColumnsNodeView),
      // Card 24 (spec 04): in Yjs mode the collaboration extension drives
      // undo/redo off the shared document, so the local history is off.
      history: collab ? false : undefined,
      ...(options?.headingLevels === undefined ? {} : { headingLevels: options.headingLevels }),
    }),
    Placeholder.configure({ placeholder: t('editor:placeholder') }),
    SlashMenu(
      t,
      media !== undefined
        ? {
            pickImage: (editor) => mediaUploadApi(editor)?.openPicker('image'),
            pickFile: (editor) => mediaUploadApi(editor)?.openPicker('file'),
          }
        : options?.slashMedia,
      options?.slashHidden,
    ),
    shortcuts,
    taskShortcut,
    // Card 26: the block drag handle (docs/spec/04 "Block handle — move
    // block within the page") plus its keyboard alternative.
    BlockDragHandle.configure({
      label: t('editor:dragHandle'),
      addLabel: t('editor:slashMenuLabel'),
    }),
    ...(media === undefined ? [] : [MediaUpload(t, media)]),
    // Card 27: every pasted HTML (external sources and internal copies
    // alike) is mapped onto the schema before ProseMirror parses it; the
    // data:-image upload part rides the media channel of card 22b.
    PasteCleanup.configure({ media: media ?? null, t }),
    ...injected,
  ];
}

export interface PageEditorProps {
  /** Initial document; the component takes ownership from here on (the
   * caller keeps the published copy elsewhere). Omitted in Yjs mode: the
   * collaboration server seeds the document (card 24). */
  content?: JSONContent;
  /** Extra extensions appended after the core set (collab seam). */
  extensions?: Extensions;
  /** Yjs mode (card 24): StarterKit history off and no blockId bootstrap —
   * the shared document arrives with its ids from the server. */
  collab?: boolean;
  onChange?: (doc: JSONContent) => void;
  /** Fired once the editor exists and existing blocks carry their ids —
   * the moment a caller should capture its "clean" baseline. */
  onReady?: (editor: Editor) => void;
  /** Present in edit mode with a saved page: switches on the file
   * paste/drop upload flow of card 22b (uploads attach to this page). */
  pageId?: string;
  /** Called with the file name when an upload failed; the page turns it
   * into an error toast. */
  onUploadError?: (filename: string) => void;
  /** F3 (page screen 27.12.2026): DOM node the format toolbar renders into
   * (React portal) so it can dock below the page bar instead of scrolling
   * with the document. Without a host the toolbar stays inline as before
   * (template editor etc.). */
  toolbarHost?: HTMLElement | null;
}

export function PageEditor({
  content,
  extensions,
  collab,
  onChange,
  onReady,
  pageId,
  onUploadError,
  toolbarHost,
}: PageEditorProps) {
  const { t } = useTranslation();
  // The onError callback may change identity on every render; the media
  // options object must stay stable or the editor would be rebuilt.
  const uploadErrorRef = useRef(onUploadError);
  uploadErrorRef.current = onUploadError;
  const media = useMemo(
    () =>
      pageId === undefined
        ? undefined
        : {
            pageId,
            onError: (filename: string) => uploadErrorRef.current?.(filename),
          },
    [pageId],
  );
  const fullExtensions = useMemo(
    () => pageEditorExtensions(t, extensions ?? [], media, collab === true),
    [t, extensions, media, collab],
  );
  const editor = useEditor(
    {
      // Card B2: tiptap creates the Editor during render by default, and the
      // collaboration-caret plugin writes local presence into the ydoc
      // awareness as part of that creation. The awareness 'update' event
      // fires synchronously, so useCollab's listener ran its setPeers state
      // update (owned by PageView) while PageEditor was still rendering —
      // React's "Cannot update a component while rendering a different
      // component" warning on every page mount. tiptap's documented escape
      // hatch moves editor creation into an effect, keeping every boot side
      // effect outside the render phase; the extra frame with
      // `editor === null` renders nothing (see the null guard below).
      immediatelyRender: false,
      autofocus: false,
      editable: true,
      extensions: fullExtensions,
      // In Yjs mode the editor boots on a TRULY empty doc (card B3):
      // tiptap's schema default fills a placeholder paragraph, and that
      // placeholder gets synced into the shared fragment as a real empty
      // block on the first local transaction — a ghost block that every
      // later reload keeps. An explicit empty doc leaves nothing to merge;
      // the synced collaboration document fills the editor.
      ...(collab === true
        ? { content: { type: 'doc', content: [] } }
        : content === undefined
          ? {}
          : { content }),
      onCreate: ({ editor: created }) => {
        if (collab === true) {
          // Dispatching into the empty pre-sync document would inject a
          // ghost block into the shared fragment; the server document
          // already carries the block ids (card 24).
          return;
        }
        // Assign block ids once at mount so the baseline and every later
        // save contain ids (shared/editor/blockId) without the first
        // keystroke counting as an edit.
        const tr = created.state.tr;
        if (ensureBlockIds(tr)) {
          created.view.dispatch(tr);
        }
      },
      onUpdate: ({ editor: updated }) => {
        onChange?.(updated.getJSON());
      },
    },
    [fullExtensions],
  );

  useEffect(() => {
    if (editor !== null) {
      onReady?.(editor);
    }
  }, [editor, onReady]);

  if (editor === null) {
    return null;
  }
  const toolbar = (
    <FormatToolbar
      editor={editor}
      onPickImage={
        media === undefined
          ? undefined
          : () => {
              mediaUploadApi(editor)?.openPicker('image');
            }
      }
      afterTools={
        pageId === undefined ? undefined : <VoiceInputButton editor={editor} pageId={pageId} />
      }
    />
  );
  return (
    <div className="page-content page-editor" data-testid="page-editor">
      {/* F3: on the page screen the toolbar docks into the host below the
        page bar (sticky there); hosts without a dock keep it inline. */}
      {toolbarHost !== undefined && toolbarHost !== null
        ? createPortal(toolbar, toolbarHost)
        : toolbar}
      <EditorContent editor={editor} />
      <BubbleMenu editor={editor} shouldShow={shouldShowToolbar}>
        <BubbleToolbar editor={editor} />
      </BubbleMenu>
      <BubbleMenu editor={editor} shouldShow={shouldShowTableMenu}>
        <TableMenu editor={editor} />
      </BubbleMenu>
      {/* Card 25: kind switch and unwrap for the panel under the caret. */}
      <BubbleMenu editor={editor} shouldShow={shouldShowPanelMenu}>
        <PanelMenu editor={editor} />
      </BubbleMenu>
      {/* Card U3: unwrap and whole-block delete for the two columns block. */}
      <BubbleMenu editor={editor} shouldShow={shouldShowColumnsMenu}>
        <ColumnsMenu editor={editor} />
      </BubbleMenu>
    </div>
  );
}
