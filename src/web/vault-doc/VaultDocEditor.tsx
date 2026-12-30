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
import type { VaultWikiContext } from './nodes';
import { VaultMediaUpload, vaultMediaApi } from './media';
import { pmDocToVaultBlocks, titleBlockOf, vaultDocToPmDoc } from './mapping';
import type { VaultLinkContext } from './mapping';

/** Slash entries the vault editor hides (card V8 §3): structures Markdown
 * cannot express. The keyboard shortcuts stay — pasted Markdown of the
 * same shapes keeps working through the code/quote fallbacks. */
export const VAULT_SLASH_HIDDEN: readonly string[] = [
  'twoColumn',
  'toc',
  'status',
  'details',
  'bpmn',
  'file',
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
  /** uploads an image, resolves to the attachment node id */
  onUploadImage: (file: File) => Promise<string>;
  onUploadError: (filename: string) => void;
  /** latest unsaved text for the conflict dialog's "Copy my text" */
  draftRef: { current: string | null };
  onStatus: (status: VaultDocStatus) => void;
  /** performs the write against the current base hash */
  onSave: (text: string) => Promise<VaultSaveResult>;
  onAttachmentUrl: (nodeId: string) => string;
}

export function VaultDocEditor({
  file,
  editable,
  nodes,
  reloadToken,
  toolbarHost,
  wikiRef,
  onUploadImage,
  onUploadError,
  draftRef,
  onStatus,
  onSave,
  onAttachmentUrl,
}: VaultDocEditorProps): ReactElement | null {
  const { t } = useTranslation();

  // Callbacks ride refs so the editor keeps one stable extension set.
  const uploadRef = useRef(onUploadImage);
  uploadRef.current = onUploadImage;
  const uploadErrorRef = useRef(onUploadError);
  uploadErrorRef.current = onUploadError;
  const attachmentUrlRef = useRef(onAttachmentUrl);
  attachmentUrlRef.current = onAttachmentUrl;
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
          VaultWikiLink.configure({ ctx: wikiRef }),
          VaultRawBlock.configure({ hint: t('vaults:rawBlockHint') }),
          VaultMediaUpload({
            upload: (image) => uploadRef.current(image),
            urlFor: (nodeId) => attachmentUrlRef.current(nodeId),
            onError: (name) => uploadErrorRef.current(name),
          }),
        ],
        undefined,
        false,
        {
          slashHidden: VAULT_SLASH_HIDDEN,
          headingLevels: [1, 2, 3, 4, 5, 6],
          slashMedia: {
            pickImage: (editor) => vaultMediaApi(editor)?.openPicker(),
            pickFile: () => undefined, // other files arrive with card V8b
          },
        },
      ),
    [t, wikiRef],
  );

  const timerRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);
  const conflictRef = useRef(false);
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
    return serializeVaultMarkdown(parsed.doc.text, parsed.doc, edited);
  }

  function setStatus(status: VaultDocStatus): void {
    if (statusRef.current !== status) {
      statusRef.current = status;
      onStatusRef.current(status);
    }
  }

  function handleUpdate(): void {
    if (conflictRef.current || !editable) {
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

/** The heading the page shows as title (card V8 §2). */
export function vaultTitleBlock(doc: VaultSourceDoc) {
  return titleBlockOf(doc);
}
