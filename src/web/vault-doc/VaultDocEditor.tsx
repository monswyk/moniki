/**
 * The vault document editor (card V8, spec 13 §3/§5). It reuses the page
 * editor's extension set (no Yjs session, no publish flow), maps the parsed
 * Markdown source into the document and back, and owns the autosave:
 *
 * - every change recomputes the would-be file text through V2
 *   `serializeVaultMarkdown`; equal to the stored text means "no real
 *   change" — status stays Saved and nothing is sent,
 * - otherwise a save runs 1.5 s after the last keystroke, and immediately
 *   on unmount (leaving the page),
 * - a 409 stops autosave and surfaces the conflict to the page; the draft
 *   stays visible in the editor and reachable through "Copy my text".
 */

import { useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { ReactElement } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import { useTranslation } from 'react-i18next';

import {
  parseVaultMarkdown,
  renderNode,
  serializeVaultMarkdown,
} from '../../shared/vault-markdown';
import type { VaultSourceDoc } from '../../shared/vault-markdown';
import { BubbleToolbar } from '../editor/toolbar';
import { FormatToolbar } from '../editor/format-toolbar';
import { TableMenu, shouldShowTableMenu } from '../editor/table-menu';
import { PanelMenu, shouldShowPanelMenu } from '../editor/panel-menu';
import { pageEditorExtensions, shouldShowToolbar } from '../editor/PageEditor';
import type { VaultFileResponse, VaultNodeRow } from '../api/vaults';
import { VaultRawBlock, VaultWikiLink, setVaultWikiBrokenHint } from './nodes';
import { VaultBlockIds } from './block-ids';
import { VaultLiveFlash, setLiveFlash } from './live-flash';
import type { VaultWikiContext } from './nodes';
import { VaultMediaUpload, vaultMediaApi } from './media';
import type { VaultUploadResult } from './media';
import { VaultWikiSuggest } from './wiki-suggest';
import { pmDocToVaultBlocks, titleBlockOf, vaultDocToPmDoc } from './mapping';
import { TextSelection } from '@tiptap/pm/state';
import type { Node as PMNode } from '@tiptap/pm/model';
import type { VaultLinkContext } from './mapping';

/** Slash entries the vault editor hides (card V8 §3): structures Markdown
 * cannot express. The keyboard shortcuts stay — pasted Markdown of the
 * same shapes keeps working through the code/quote fallbacks. V8b gave
 * `file` back: other files arrive as attachment links. */
export const VAULT_SLASH_HIDDEN: readonly string[] = [
  'twoColumn',
  'toc',
  'status',
  'details',
  'bpmn',
];

/** Bubble-toolbar marks without a Markdown spelling. */
const VAULT_HIDDEN_MARKS: readonly string[] = ['underline', 'highlight'];

const AUTOSAVE_MS = 1500;

export type VaultDocStatus = 'saved' | 'dirty' | 'saving' | 'conflict';

export type VaultSaveResult = 'saved' | 'conflict' | 'error';

export interface VaultDocEditorProps {
  /** The stored file — the base for hashing and for the clean check. */
  file: VaultFileResponse;
  editable: boolean;
  /** Every node of the vault (images, wiki targets); already loaded. */
  nodes: VaultNodeRow[];
  /** bumped by the page when the document must be rebuilt from `file` */
  reloadToken: number;
  toolbarHost: HTMLElement | null;
  wikiRef: { current: VaultWikiContext };
  /** uploads one file as a vault attachment into this folder; resolves with
   * the stored name — a taken name becomes a numbered free name (card V8b) */
  onUpload: (file: File) => Promise<VaultUploadResult>;
  onUploadError: (filename: string) => void;
  /** latest unsaved text for the conflict dialog's "Copy my text" */
  draftRef: { current: string | null };
  onStatus: (status: VaultDocStatus) => void;
  /** performs the write against the current base hash */
  onSave: (text: string) => Promise<VaultSaveResult>;
  onAttachmentUrl: (nodeId: string) => string;
  /** slash "Properties": the page creates the frontmatter block (card V8b) */
  onAddProperties: () => void;
  /** imperative handle for page-side text edits (properties, restore) */
  editorApiRef: { current: VaultDocEditorApi | null };
  /** V9: translated labels and the decision handler for merge markers */
  conflictUiRef: {
    current: {
      ownLabel: string;
      foreignLabel: string;
      useMine: string;
      discard: string;
      resolve: (index: number, decision: 'mine' | 'theirs') => void;
    } | null;
  };
}

/**
 * Imperative surface for page-level file text changes that must not fight
 * the autosave (card V8b): the properties row and the version restore read
 * the editor's current text, save it through the page, and hand the stored
 * text back so the editor re-anchors its parse base — keeping the open
 * document for frontmatter-only edits, reloading it after a restore.
 */
export interface VaultDocEditorApi {
  /** the text the editor currently represents (draft when dirty) */
  currentText(): string;
  /** adopt the stored text as the new parse base; `reloadDoc` re-sets the
   * document (version restore), frontmatter-only edits keep it open */
  adopt(text: string, reloadDoc: boolean): void;
  /** V9: adopt an external change in place — same editor instance, scroll
   * position and cursor restored as near as possible, `flashIndexes` are the
   * top-level block indexes that changed (they flash shortly) */
  liveAdopt(text: string, flashIndexes: number[]): void;
}

export function VaultDocEditor({
  file,
  editable,
  nodes,
  reloadToken,
  toolbarHost,
  wikiRef,
  onUpload,
  onUploadError,
  draftRef,
  onStatus,
  onSave,
  onAttachmentUrl,
  onAddProperties,
  editorApiRef,
  conflictUiRef,
}: VaultDocEditorProps): ReactElement | null {
  const { t } = useTranslation();

  // Callbacks ride refs so the editor keeps one stable extension set.
  const uploadRef = useRef(onUpload);
  uploadRef.current = onUpload;
  const uploadErrorRef = useRef(onUploadError);
  uploadErrorRef.current = onUploadError;
  const attachmentUrlRef = useRef(onAttachmentUrl);
  attachmentUrlRef.current = onAttachmentUrl;
  const addPropertiesRef = useRef(onAddProperties);
  addPropertiesRef.current = onAddProperties;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  // The parsed source of the currently mounted revision. Recomputed only
  // when the page bumps `reloadToken` (a reload after a conflict, or a new
  // file); a successful save keeps the editor and re-baselines the text.
  const parsedRef = useRef<{ token: number; content: string; doc: VaultSourceDoc }>(null);
  if (parsedRef.current === null || parsedRef.current.token !== reloadToken) {
    parsedRef.current = {
      token: reloadToken,
      content: file.content,
      doc: parseVaultMarkdown(file.content),
    };
  }

  const baseRef = useRef(file);
  baseRef.current = file;

  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  const linkContext = useMemo(
    () => buildLinkContext(nodesRef, attachmentUrlRef, parsedRef),
    // the context object is stable; it reads the refs when used
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const extensions = useMemo(
    () =>
      pageEditorExtensions(
        t,
        [
          VaultBlockIds,
          VaultLiveFlash,
          VaultWikiLink.configure({ ctx: wikiRef }),
          VaultRawBlock.configure({ hint: t('vaults:rawBlockHint'), conflicts: conflictUiRef }),
          VaultMediaUpload({
            upload: (file) => uploadRef.current(file),
            onError: (name) => uploadErrorRef.current(name),
          }),
          VaultWikiSuggest({ nodesRef }),
        ],
        undefined,
        false,
        {
          slashHidden: VAULT_SLASH_HIDDEN,
          headingLevels: [1, 2, 3, 4, 5, 6],
          slashMedia: {
            pickImage: (editor) => vaultMediaApi(editor)?.openPicker(),
            pickFile: (editor) => vaultMediaApi(editor)?.openFilePicker(),
            openProperties: () => addPropertiesRef.current(),
          },
        },
      ),
    [t, wikiRef],
  );

  const timerRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);
  const conflictRef = useRef(false);
  // set while `liveAdopt` replaces the document: the resulting onUpdate is
  // an external change landing, not an edit — autosave must stay silent
  const adoptedExternallyRef = useRef(false);
  const statusRef = useRef<VaultDocStatus>('saved');
  const appliedTokenRef = useRef(reloadToken);

  const editor = useEditor(
    {
      immediatelyRender: false,
      autofocus: false,
      editable,
      extensions,
      content: vaultDocToPmDoc(parsedRef.current.doc, linkContext),
      onCreate: ({ editor: created }) => {
        setVaultWikiBrokenHint(created, t('vaults:wikiBroken'));
      },
      onUpdate: () => {
        handleUpdate();
      },
    },
    // one editor per mounted file revision; `reloadToken` rebuilds it
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [extensions, reloadToken],
  );

  function currentDraft(): string | null {
    if (editor === null) {
      return null;
    }
    const parsed = parsedRef.current;
    if (parsed === null) {
      return null;
    }
    const edited = pmDocToVaultBlocks(editor.getJSON(), parsed.doc, linkContext);
    // TipTap normalizes a document that ends in a raw block or embed by
    // appending an empty paragraph; it is an editing affordance, not a
    // change — dropping it keeps a pure open byte-identical to the file
    // so the autosave stays silent (card V8b, mirrors V8 behaviour).
    const blocks = [...edited.blocks];
    while (blocks.length > parsed.doc.blocks.length) {
      const last = blocks[blocks.length - 1];
      if (
        last === undefined ||
        last.node.type !== 'paragraph' ||
        (last.node.content?.length ?? 0) > 0
      ) {
        break;
      }
      blocks.pop();
    }
    return serializeVaultMarkdown(parsed.doc.text, parsed.doc, {
      ...edited,
      blocks: blocks as typeof edited.blocks,
    });
  }

  function setStatus(status: VaultDocStatus): void {
    if (statusRef.current !== status) {
      statusRef.current = status;
      onStatusRef.current(status);
    }
  }

  function handleUpdate(): void {
    if (conflictRef.current || adoptedExternallyRef.current || !editable) {
      return;
    }
    const draft = currentDraft();
    if (draft === null) {
      return;
    }
    if (draft === baseRef.current.content) {
      // no real change (typing and deleting again): stay Saved, send nothing
      dirtyRef.current = false;
      draftRef.current = null;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setStatus('saved');
      return;
    }
    dirtyRef.current = true;
    draftRef.current = draft;
    setStatus('dirty');
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void performSave(draft);
    }, AUTOSAVE_MS);
  }

  async function performSave(draft: string): Promise<void> {
    setStatus('saving');
    const result = await onSaveRef.current(draft);
    if (result === 'saved') {
      dirtyRef.current = false;
      draftRef.current = null;
      // the new base arrives through the `file` prop; the serialized text
      // now equals it, so the status simply returns to Saved
      setStatus('saved');
    } else if (result === 'conflict') {
      conflictRef.current = true;
      setStatus('conflict');
    } else {
      setStatus('dirty'); // transient failure: text stays, user can retry
    }
  }

  // Leaving the page saves what is pending (card V8 §4).
  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      if (dirtyRef.current && !conflictRef.current) {
        const draft = currentDraft();
        if (draft !== null && draft !== baseRef.current.content) {
          void onSaveRef.current(draft);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor],
  );

  useEffect(() => {
    if (editor === null) {
      return;
    }
    editor.setEditable(editable);
  }, [editor, editable]);

  // Page-side text changes (properties row, version restore) drive the
  // editor through this handle so the autosave never races them (card V8b).
  useEffect(() => {
    if (editor === null) {
      return;
    }
    editorApiRef.current = {
      currentText: () => currentDraft() ?? baseRef.current.content,
      liveAdopt: (text, flashIndexes) => {
        const view = editor.view;
        const scrollEl = scrollContainer(view.dom);
        const scrollTop = scrollEl?.scrollTop ?? 0;
        // character offset of the cursor in the CURRENT document text —
        // the position it maps to in the new text is as near as it gets
        const headChar = view.state.doc.textBetween(
          0,
          view.state.selection.from,
          '\n',
          '\n',
        ).length;
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        dirtyRef.current = false;
        draftRef.current = null;
        conflictRef.current = false;
        const parsed = parseVaultMarkdown(text);
        const token = parsedRef.current?.token ?? reloadToken;
        parsedRef.current = { token, content: text, doc: parsed };
        adoptedExternallyRef.current = true;
        try {
          editor.commands.setContent(vaultDocToPmDoc(parsed, linkContext));
        } finally {
          adoptedExternallyRef.current = false;
        }
        const state = editor.view.state;
        const pos = charPosition(state.doc, headChar);
        editor.view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(pos))));
        if (scrollEl !== null) {
          scrollEl.scrollTop = scrollTop;
        }
        if (flashIndexes.length > 0) {
          setLiveFlash(editor.view, flashIndexes);
        }
        setStatus('saved');
      },
      adopt: (text, reloadDoc) => {
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        dirtyRef.current = false;
        draftRef.current = null;
        conflictRef.current = false;
        const parsed = parseVaultMarkdown(text);
        const token = parsedRef.current?.token ?? reloadToken;
        parsedRef.current = { token, content: text, doc: parsed };
        if (reloadDoc) {
          appliedTokenRef.current = token;
          editor.commands.setContent(vaultDocToPmDoc(parsed, linkContext));
        }
        setStatus('saved');
      },
    };
    return () => {
      editorApiRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  // The vault tree changed (an upload landed, a file was created or
  // renamed): repaint every wiki chip so broken links settle (card V8b).
  useEffect(() => {
    if (editor === null) {
      return;
    }
    // a meta transaction only: the document itself stays untouched, so
    // the autosave never sees a phantom edit (open-only must send nothing)
    editor.view.dispatch(editor.state.tr.setMeta('vaultWikiRepaint', true));
  }, [nodes, editor]);

  // Reload (conflict dialog or external change): rebuild the document from
  // the stored text and drop every local draft.
  useEffect(() => {
    if (editor === null || appliedTokenRef.current === reloadToken) {
      return;
    }
    appliedTokenRef.current = reloadToken;
    conflictRef.current = false;
    dirtyRef.current = false;
    draftRef.current = null;
    const parsed = parsedRef.current;
    if (parsed !== null) {
      editor.commands.setContent(vaultDocToPmDoc(parsed.doc, linkContext));
    }
    setStatus('saved');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadToken, editor]);

  if (editor === null) {
    return null;
  }

  const toolbar = (
    <FormatToolbar
      editor={editor}
      onPickImage={() => {
        vaultMediaApi(editor)?.openPicker();
      }}
    />
  );

  return (
    <div className="page-content page-editor vault-doc-editor" data-testid="vault-doc-editor">
      {editable && toolbarHost !== null ? createPortal(toolbar, toolbarHost) : null}
      <EditorContent editor={editor} />
      {editable ? (
        <>
          <BubbleMenu editor={editor} shouldShow={shouldShowToolbar}>
            <BubbleToolbar editor={editor} hiddenKeys={VAULT_HIDDEN_MARKS} />
          </BubbleMenu>
          <BubbleMenu editor={editor} shouldShow={shouldShowTableMenu}>
            <TableMenu editor={editor} mergeSplit={false} />
          </BubbleMenu>
          <BubbleMenu editor={editor} shouldShow={shouldShowPanelMenu}>
            <PanelMenu editor={editor} />
          </BubbleMenu>
        </>
      ) : null}
    </div>
  );
}

/** The page's tree (kept in a ref by the caller) resolved against stored
 * Markdown urls: attachments of this vault become serving URLs and back. */
function buildLinkContext(
  nodesRef: { current: VaultNodeRow[] },
  urlRef: { current: (nodeId: string) => string },
  parsedRef: { current: { token: number; content: string; doc: VaultSourceDoc } | null },
): VaultLinkContext {
  function findAttachment(candidate: string): VaultNodeRow | null {
    const clean = candidate.replace(/^\.\//, '').replace(/^\/+/, '');
    if (clean === '') {
      return null;
    }
    const lower = clean.toLowerCase();
    const rows = nodesRef.current.filter((row) => row.kind === 'attachment');
    const byPath = rows.find((row) => row.path.toLowerCase() === lower);
    if (byPath !== undefined) {
      return byPath;
    }
    const leaf = lower.slice(lower.lastIndexOf('/') + 1);
    const byName = rows.filter((row) => row.name.toLowerCase() === leaf);
    if (byName.length === 0) {
      return null;
    }
    return byName.reduce((shortest, row) =>
      row.path.length < shortest.path.length ? row : shortest,
    );
  }
  return {
    imageSrc(url) {
      const found = findAttachment(url);
      return found === null ? url : urlRef.current(found.id);
    },
    imageMarkdownUrl(src) {
      const match = /^\/api\/vaults\/[^/]+\/attachments\/([^/]+)$/.exec(src);
      if (match === null) {
        return src;
      }
      const row = nodesRef.current.find((candidate) => candidate.id === match[1]);
      return row === undefined ? src : row.path;
    },
    renderFallback(node) {
      const parsed = parsedRef.current;
      if (parsed === null) {
        return '';
      }
      return renderNode(node, parsed.doc.style);
    },
  };
}

/** Nearest scrollable ancestor of the editor DOM (the page body in the
 * vault document screen). */
function scrollContainer(dom: HTMLElement): HTMLElement | null {
  let node: HTMLElement | null = dom.parentElement;
  while (node !== null) {
    const style = window.getComputedStyle(node);
    if (
      (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
      node.scrollHeight > node.clientHeight
    ) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

/** PM position that best matches a plain-text offset of the document (used
 * to restore the cursor after an in-place live reload; block boundaries
 * count as one newline, mirroring `textBetween`). */
function charPosition(doc: PMNode, headChar: number): number {
  let acc = 0;
  let found = 1;
  doc.descendants((node, pos) => {
    if (found !== 1 || acc >= headChar) {
      return false;
    }
    if (node.isText) {
      const text = node.text ?? '';
      if (acc + text.length >= headChar) {
        found = Math.max(1, Math.min(doc.content.size, pos + (headChar - acc)));
        return false;
      }
      acc += text.length;
      return false;
    }
    if (node.isBlock) {
      acc += 1;
    }
    return true;
  });
  return found;
}

/** The heading the page shows as title (card V8 §2). */
export function vaultTitleBlock(doc: VaultSourceDoc) {
  return titleBlockOf(doc);
}
