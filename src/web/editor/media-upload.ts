import type { Editor, JSONContent } from '@tiptap/core';
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { TFunction } from 'i18next';
import { v7 as uuidv7 } from 'uuid';
import type { Attachment } from '../api/types';
import { apiUpload } from '../api/client';
import { attachmentUrl } from '../../shared/editor/attachment';

/**
 * File paste/drop upload (docs/spec/04 "Editing UX" + "Drag & drop", card
 * 22b): files pasted or dropped into the editor upload to the current page
 * (`attachments.upload`) and become an image node (image MIME types) or an
 * inline attachment node (everything else) at the caret/drop position.
 * While an upload runs, the plugin paints a non-invasive placeholder
 * decoration at the target position — nothing invalid enters the document,
 * so the doc stays publishable at any moment. On failure the placeholder is
 * removed and the page surfaces an error toast. HTML pastes without files
 * are left to the default paste handling, so an external `<img src>` keeps
 * its URL (no upload).
 */

/** 'image' uploads become image nodes, 'file' uploads attachment nodes. */
export type MediaKind = 'image' | 'file';

export interface MediaUploadOptions {
  /** Uploads attach to this page (`attachments.upload` requires edit on it). */
  pageId: string;
  /** Called with the file name when an upload failed — the page turns it
   * into an error toast. */
  onError: (filename: string) => void;
}

/** Imperative API of the extension (slash menu entries open the picker). */
export interface MediaUploadApi {
  openPicker: (kind: MediaKind) => void;
}

interface MediaUploadStorage {
  api: MediaUploadApi | null;
}

interface PendingUpload {
  id: string;
  /** True for image uploads: the placeholder renders as a block. */
  block: boolean;
  pos: number;
  filename: string;
  /** The placeholder element lives with the entry so re-computing the
   * decoration set never rebuilds (and re-animates) the DOM. */
  element: HTMLElement;
}

interface UploadMeta {
  add?: PendingUpload;
  remove?: string;
}

/** Dedicated key so tests and later cards address this plugin directly. */
export const MEDIA_UPLOAD_KEY = new PluginKey<readonly PendingUpload[]>('monikiMediaUpload');

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/');
}

/** One file to `attachments.upload` (multipart, field name irrelevant to
 * the route). Resolves with the stored attachment row. */
export function uploadAttachment(pageId: string, file: File): Promise<Attachment> {
  const form = new FormData();
  form.append('file', file, file.name);
  return apiUpload<Attachment>(`/api/pages/${encodeURIComponent(pageId)}/attachments`, form);
}

/** The JSON of the node an uploaded file becomes (schema-validated before
 * insertion via `schema.nodeFromJSON`). */
export function uploadedNode(kind: MediaKind, attachment: Attachment): JSONContent {
  if (kind === 'image') {
    return {
      type: 'image',
      attrs: {
        attachmentId: attachment.id,
        src: attachmentUrl(attachment.id, attachment.filename),
        alt: attachment.filename,
        width: null,
        align: null,
        caption: null,
      },
    };
  }
  return {
    type: 'attachment',
    attrs: {
      attachmentId: attachment.id,
      filename: attachment.filename,
      size: attachment.size,
      mime: attachment.mime,
    },
  };
}

function placeholderElement(t: TFunction, filename: string, block: boolean): HTMLElement {
  const element = document.createElement('div');
  element.className = block
    ? 'media-upload-placeholder'
    : 'media-upload-placeholder media-upload-placeholder--inline';
  element.setAttribute('data-testid', 'upload-placeholder');
  element.setAttribute('aria-busy', 'true');
  element.textContent = t('editor:uploading', { filename });
  return element;
}

function applyPending(tr: Transaction, value: readonly PendingUpload[]): readonly PendingUpload[] {
  let next = value.map((pending) => ({ ...pending, pos: tr.mapping.map(pending.pos) }));
  const meta = tr.getMeta(MEDIA_UPLOAD_KEY) as UploadMeta | undefined;
  if (meta?.remove !== undefined) {
    next = next.filter((pending) => pending.id !== meta.remove);
  }
  if (meta?.add !== undefined) {
    next = [...next, meta.add];
  }
  return next;
}

/** Inline nodes (attachment) need a position inside inline content; a drop
 * coordinate can land between blocks, so such positions are nudged to the
 * nearest text position. */
function inlineInsertPos(state: EditorState, pos: number): number {
  const safe = Math.max(0, Math.min(pos, state.doc.content.size));
  const $pos = state.doc.resolve(safe);
  if ($pos.parent.inlineContent) {
    return safe;
  }
  return TextSelection.near($pos).from;
}

/** Uploads one file: placeholder now, node on success, placeholder gone +
 * onError on failure. Positions of concurrent uploads stay correct because
 * every pending position is mapped through each transaction.
 * Exported for the paste cleanup (card 27), which routes `data:` images of
 * pasted HTML through this exact lifecycle; it requires the MediaUpload
 * plugin on the same editor, which `pageEditorExtensions` guarantees when
 * both receive the same `MediaUploadOptions`. */
export function uploadOne(
  editor: Editor,
  t: TFunction,
  options: MediaUploadOptions,
  kind: MediaKind,
  file: File,
  pos: number,
): void {
  const block = kind === 'image';
  const pending: PendingUpload = {
    id: uuidv7(),
    block,
    pos: block ? Math.min(pos, editor.state.doc.content.size) : inlineInsertPos(editor.state, pos),
    filename: file.name,
    element: placeholderElement(t, file.name, block),
  };
  editor.view.dispatch(editor.state.tr.setMeta(MEDIA_UPLOAD_KEY, { add: pending }));
  void uploadAttachment(options.pageId, file).then(
    (attachment) => {
      if (editor.isDestroyed) {
        return;
      }
      const pendings = MEDIA_UPLOAD_KEY.getState(editor.state) ?? [];
      const current = pendings.find((entry) => entry.id === pending.id);
      if (current === undefined) {
        return;
      }
      const node = editor.state.schema.nodeFromJSON(uploadedNode(kind, attachment));
      editor.view.dispatch(
        editor.state.tr.insert(current.pos, node).setMeta(MEDIA_UPLOAD_KEY, {
          remove: pending.id,
        }),
      );
    },
    () => {
      if (!editor.isDestroyed) {
        editor.view.dispatch(editor.state.tr.setMeta(MEDIA_UPLOAD_KEY, { remove: pending.id }));
      }
      options.onError(file.name);
    },
  );
}

function startFiles(
  editor: Editor,
  t: TFunction,
  options: MediaUploadOptions,
  files: readonly File[],
  pos: number,
): void {
  for (const file of files) {
    uploadOne(editor, t, options, isImageFile(file) ? 'image' : 'file', file, pos);
  }
}

/** The invisible `<input type=file>` behind the slash menu entries. */
function openFilePicker(start: (files: readonly File[]) => void, kind: MediaKind): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = kind === 'image';
  if (kind === 'image') {
    input.accept = 'image/*';
  }
  input.addEventListener('change', () => {
    const files = input.files;
    if (files !== null && files.length > 0) {
      start(Array.from(files));
    }
  });
  input.click();
}

/** The media upload extension. Built once per editor together with the
 * other page-editor extensions, so `t` and the page are fixed for its life. */
export function MediaUpload(t: TFunction, options: MediaUploadOptions): Extension {
  return Extension.create<MediaUploadStorage>({
    name: 'mediaUpload',

    addStorage() {
      return { api: null };
    },

    addProseMirrorPlugins() {
      const editor = this.editor;
      const start = (files: readonly File[], pos?: number): void => {
        if (!editor.isEditable) {
          return;
        }
        startFiles(editor, t, options, files, pos ?? editor.state.selection.from);
      };
      this.storage.api = {
        openPicker: (kind: MediaKind) => openFilePicker((files) => start(files), kind),
      };

      return [
        new Plugin<readonly PendingUpload[]>({
          key: MEDIA_UPLOAD_KEY,
          state: {
            init: () => [],
            apply: applyPending,
          },
          props: {
            decorations: (state) => {
              const pendings = MEDIA_UPLOAD_KEY.getState(state) ?? [];
              return DecorationSet.create(
                state.doc,
                pendings.map((pending) =>
                  Decoration.widget(pending.pos, pending.element, {
                    block: pending.block,
                    key: pending.id,
                    side: -1,
                  }),
                ),
              );
            },
            handlePaste: (view, event) => {
              const files = event.clipboardData?.files;
              if (files === undefined || files === null || files.length === 0) {
                // Text/HTML paste: the default pipeline parses it, which
                // keeps external image URLs external (card 22b).
                return false;
              }
              event.preventDefault();
              start(Array.from(files), view.state.selection.from);
              return true;
            },
            handleDrop: (view, event) => {
              const files = (event as DragEvent).dataTransfer?.files;
              if (files === undefined || files === null || files.length === 0) {
                return false;
              }
              event.preventDefault();
              const { clientX, clientY } = event as MouseEvent;
              const coords = view.posAtCoords({ left: clientX, top: clientY });
              start(Array.from(files), coords?.pos ?? view.state.selection.from);
              return true;
            },
            handleDOMEvents: {
              // In the editable view a plain click on an attachment chip
              // selects it instead of navigating away; Ctrl/Cmd+click keeps
              // the link behaviour.
              click: (view, event) => {
                if (!view.editable || event.metaKey || event.ctrlKey) {
                  return false;
                }
                const target = event.target;
                if (!(target instanceof HTMLElement)) {
                  return false;
                }
                if (target.closest('a[data-attachment-id]') === null) {
                  return false;
                }
                event.preventDefault();
                return true;
              },
            },
          },
        }),
      ];
    },
  });
}

/** The imperative API of the media upload plugin, if the editor has one. */
export function mediaUploadApi(editor: Editor): MediaUploadApi | null {
  const storage: unknown = (editor.storage as unknown as Record<string, unknown>)['mediaUpload'];
  if (typeof storage === 'object' && storage !== null && 'api' in storage) {
    return (storage as MediaUploadStorage).api;
  }
  return null;
}
