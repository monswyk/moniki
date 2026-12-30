/**
 * Attachment upload for the vault editor (cards V8/V8b). The page editor's
 * media extension (card 22b) is welded to page attachments; vault uploads
 * are vault attachments with folder context (spec 13 §7), so this is the
 * vault-shaped sibling: paste, drop, toolbar button and slash entry all
 * upload through the vault endpoint into the folder of the open file and
 * insert the result at the caret or drop point.
 *
 * Card V8b writes the result the way a vault file spells it: images become
 * `![[name]]` (an embedded wiki link), any other file `[[name]]` (a chip
 * linking to the attachment). A taken name is renamed by the server to a
 * numbered free name — the insertion uses the name the server reports.
 */

import { Extension } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

const PENDING_PREFIX = 'moniki-vault-pending-';

export interface VaultUploadResult {
  /** Node id of the stored attachment. */
  nodeId: string;
  /** Stored name — differs from the file name when it was taken. */
  name: string;
}

export interface VaultMediaOptions {
  /** Uploads the file as a vault attachment into the current folder. */
  upload: (file: File) => Promise<VaultUploadResult>;
  /** Called with the file name when the upload failed. */
  onError: (filename: string) => void;
}

export interface VaultMediaApi {
  /** Picker restricted to images (toolbar button). */
  openPicker: () => void;
  /** Picker without a file-type filter (slash "File"). */
  openFilePicker: () => void;
}

interface VaultMediaStorage {
  api: VaultMediaApi | null;
  pending: number;
}

export function VaultMediaUpload(options: VaultMediaOptions): Extension {
  async function startUploads(editor: Editor, files: readonly File[], pos: number): Promise<void> {
    const storage = storageOf(editor);
    if (storage === null || !editor.isEditable) {
      return;
    }
    for (const file of files) {
      const isImage = file.type.startsWith('image/');
      const marker = `${PENDING_PREFIX}${(storage.pending += 1)}`;
      const nodeType = editor.schema.nodes['vaultWikiLink'];
      if (nodeType === undefined) {
        options.onError(file.name);
        continue;
      }
      // the placeholder is an unresolved embed chip; it becomes the real
      // target when the upload answers, and disappears when it fails
      editor
        .chain()
        .focus()
        .setTextSelection(pos)
        .insertContent({ type: 'vaultWikiLink', attrs: { target: marker, embed: isImage } })
        .run();
      try {
        const stored = await options.upload(file);
        replacePending(editor, marker, stored.name);
      } catch {
        dropPending(editor, marker);
        options.onError(file.name);
      }
    }
  }

  function openPicker(editor: Editor, accept: string): void {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = accept !== '';
    input.addEventListener('change', () => {
      const files = input.files;
      if (files !== null && files.length > 0) {
        void startUploads(editor, Array.from(files), editor.state.selection.from);
      }
    });
    input.click();
  }

  return Extension.create<VaultMediaStorage>({
    name: 'vaultMediaUpload',

    addStorage() {
      return { api: null, pending: 0 };
    },

    addProseMirrorPlugins() {
      const editor = this.editor;
      this.storage.api = {
        openPicker: () => openPicker(editor, 'image/*'),
        openFilePicker: () => openPicker(editor, ''),
      };
      return [
        new Plugin({
          key: new PluginKey('vaultMediaUpload'),
          props: {
            handlePaste: (view, event) => {
              const files = event.clipboardData?.files;
              if (files === undefined || files === null || files.length === 0) {
                return false; // text/Markdown paste keeps the default pipeline
              }
              event.preventDefault();
              void startUploads(editor, Array.from(files), view.state.selection.from);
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
              void startUploads(
                editor,
                Array.from(files),
                coords?.pos ?? view.state.selection.from,
              );
              return true;
            },
          },
        }),
      ];
    },
  });
}

function storageOf(editor: Editor): VaultMediaStorage | null {
  const storage: unknown = (editor.storage as unknown as Record<string, unknown>)[
    'vaultMediaUpload'
  ];
  if (typeof storage === 'object' && storage !== null && 'api' in storage) {
    return storage as VaultMediaStorage;
  }
  return null;
}

function replacePending(editor: Editor, marker: string, name: string): void {
  const { state } = editor.view;
  let tr = state.tr;
  state.doc.descendants((node, pos) => {
    if (node.type.name === 'vaultWikiLink' && node.attrs['target'] === marker) {
      tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, target: name });
    }
    return true;
  });
  if (tr.docChanged) {
    editor.view.dispatch(tr);
  }
}

function dropPending(editor: Editor, marker: string): void {
  const { state } = editor.view;
  let tr = state.tr;
  state.doc.descendants((node, pos) => {
    if (node.type.name === 'vaultWikiLink' && node.attrs['target'] === marker) {
      tr = tr.delete(pos, pos + node.nodeSize);
    }
    return true;
  });
  if (tr.docChanged) {
    editor.view.dispatch(tr);
  }
}

export function vaultMediaApi(editor: Editor | null): VaultMediaApi | null {
  if (editor === null) {
    return null;
  }
  return storageOf(editor)?.api ?? null;
}
