/**
 * Image upload for the vault editor (card V8). The page editor's media
 * extension (card 22b) is welded to page attachments; vault images are
 * vault attachments with folder context (spec 13 §7), so this is the
 * vault-shaped sibling: paste, drop, toolbar button and slash entry all
 * upload through the vault endpoint and insert the image node at the caret
 * or drop point. Non-image files arrive with V8b (link insertion).
 */

import { Extension } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

const PENDING_PREFIX = 'moniki-vault-pending-';

export interface VaultMediaOptions {
  /** Uploads the file as a vault attachment; resolves to its node id. */
  upload: (file: File) => Promise<string>;
  /** Serving URL of an attachment node. */
  urlFor: (nodeId: string) => string;
  /** Called with the file name when the upload failed. */
  onError: (filename: string) => void;
}

export interface VaultMediaApi {
  openPicker: () => void;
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
      if (!file.type.startsWith('image/')) {
        options.onError(file.name); // other files arrive with card V8b
        continue;
      }
      const marker = `${PENDING_PREFIX}${(storage.pending += 1)}`;
      editor.chain().focus().setTextSelection(pos).setImage({ src: marker, alt: file.name }).run();
      try {
        const nodeId = await options.upload(file);
        replacePending(editor, marker, options.urlFor(nodeId));
      } catch {
        dropPending(editor, marker);
        options.onError(file.name);
      }
    }
  }

  return Extension.create<VaultMediaStorage>({
    name: 'vaultMediaUpload',

    addStorage() {
      return { api: null, pending: 0 };
    },

    addProseMirrorPlugins() {
      const editor = this.editor;
      this.storage.api = {
        openPicker: () => {
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = 'image/*';
          input.addEventListener('change', () => {
            const files = input.files;
            if (files !== null && files.length > 0) {
              void startUploads(editor, Array.from(files), editor.state.selection.from);
            }
          });
          input.click();
        },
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

function replacePending(editor: Editor, marker: string, url: string): void {
  const { state } = editor.view;
  let tr = state.tr;
  state.doc.descendants((node, pos) => {
    if (node.type.name === 'image' && node.attrs['src'] === marker) {
      tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, src: url });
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
    if (node.type.name === 'image' && node.attrs['src'] === marker) {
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
