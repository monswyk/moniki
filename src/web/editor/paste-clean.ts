import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import type { TFunction } from 'i18next';
import { cleanPasteHtml } from '../../shared/editor/paste/cleanHtml';
import { type MediaUploadOptions, uploadOne } from './media-upload';

/**
 * Paste cleanup (card 27). Two hooks, one contract:
 *
 * 1. `transformPastedHTML` (composed by TipTap into the view prop) runs the
 *    schema mapping of `cleanPasteHtml` before ProseMirror parses pasted
 *    HTML — every paste, including a copy inside Moniki, which is why the
 *    cleanup is idempotent over the schema's own markup.
 * 2. A `handlePaste` prop intercepts pastes whose HTML carries `data:`
 *    images. The schema rejects `data:` srcs by design (card 22b: an image
 *    only enters the document as an uploaded attachment), so the images are
 *    taken out of the slice, uploaded through the same card 22b lifecycle
 *    (`uploadOne`: placeholder decoration while in flight, node on
 *    success, silently dropped plus `onError` on failure) and inserted
 *    after the remaining pasted content. External image sources are kept
 *    external — a paste without `data:` images never reaches this handler.
 */

const DATA_IMAGE = /^data:image\/[a-z0-9.+-]+[;,]/i;
const MIGHT_HAVE_DATA_IMAGE = /src=["']?\s*data:image\//i;

/** File name extensions by MIME type for pasted `data:` images. */
const DATA_IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
};

/** A `data:` URL into an uploadable File, named like the clipboard flow
 * would name it (`pasted-image-N.ext`). Null for malformed payloads —
 * there is nothing to upload and nothing to insert then. */
function dataUrlToFile(src: string, index: number): File | null {
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)[^,]*,(.*)$/is.exec(src);
  const mime = match?.[1]?.toLowerCase();
  const payload = match?.[2];
  if (mime === undefined || payload === undefined) {
    return null;
  }
  let buffer: Uint8Array<ArrayBuffer>;
  try {
    buffer = /;base64/i.test(src)
      ? Uint8Array.from(atob(payload), (character) => character.codePointAt(0) ?? 0)
      : new TextEncoder().encode(decodeURIComponent(payload));
  } catch {
    return null;
  }
  if (buffer.byteLength === 0) {
    return null;
  }
  const extension = DATA_IMAGE_EXTENSIONS[mime] ?? 'png';
  return new File([buffer], `pasted-image-${String(index)}.${extension}`, { type: mime });
}

export const PasteCleanup = Extension.create<{
  media: MediaUploadOptions | null;
  t: TFunction;
}>({
  name: 'pasteCleanup',
  addOptions() {
    return { media: null, t: ((key: string) => key) as unknown as TFunction };
  },
  transformPastedHTML(html) {
    return cleanPasteHtml(html);
  },
  addProseMirrorPlugins() {
    const editor = this.editor;
    const media = this.options.media;
    const t = this.options.t;
    if (media === null) {
      return [];
    }
    /** Counts pasted images across the editor's lifetime so attachment
     * names of successive pastes differ. */
    let counter = 0;
    return [
      new Plugin({
        props: {
          handlePaste: (view, event) => {
            // Files on the clipboard belong to the MediaUpload plugin
            // (card 22b) — never touch such pastes here.
            const files = event.clipboardData?.files;
            if (files !== undefined && files !== null && files.length > 0) {
              return false;
            }
            const html = event.clipboardData?.getData('text/html');
            if (html === undefined || html === '' || !MIGHT_HAVE_DATA_IMAGE.test(html)) {
              return false;
            }
            event.preventDefault();
            const cleaned = cleanPasteHtml(html);
            const parsed = new DOMParser().parseFromString(cleaned, 'text/html');
            const sources: string[] = [];
            for (const image of [...parsed.querySelectorAll('img')]) {
              const src = image.getAttribute('src') ?? '';
              if (DATA_IMAGE.test(src)) {
                sources.push(src);
                image.remove();
              }
            }
            const insertPos = view.state.selection.from;
            const rest = parsed.body.innerHTML.trim();
            if (rest !== '') {
              editor.commands.insertContent(rest);
            }
            // After the insertion the selection ends behind the pasted
            // content; images land there, each upload mapping its position
            // through later transactions (uploadOne), so several images
            // keep their clipboard order.
            let target = rest === '' ? insertPos : editor.state.selection.to;
            for (const source of sources) {
              counter += 1;
              const file = dataUrlToFile(source, counter);
              if (file === null) {
                continue; // malformed data URL — nothing to upload
              }
              uploadOne(editor, t, media, 'image', file, target);
              target += 1; // a later image starts behind the earlier placeholder
            }
            return true;
          },
        },
      }),
    ];
  },
});
