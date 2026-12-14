import { mergeAttributes } from '@tiptap/core';
import Image from '@tiptap/extension-image';
import type { DOMOutputSpec } from '@tiptap/pm/model';

/**
 * Shared image node (docs/spec/04 "Editor schema", card 22b): based on
 * `@tiptap/extension-image` (MIT), extended with the Moniki attributes
 * `attachmentId` (uploaded file), `width` (px), `align` and `caption`. The
 * read view renders `figure.editor-image > img + figcaption`, which the
 * parse rule reads back through `closest('figure')`, so editor and server
 * round-trip the same HTML. The editing surface replaces the rendering with
 * its NodeView (web, `image-node-view.tsx`).
 *
 * Data URLs stay rejected (inherited base rule): pasted `<img src="data:…">`
 * never enters stored content — a clipboard image must go through the
 * upload flow of card 22b.
 */

/** Alignment values of the spec (docs/spec/04: image alignment). */
export const IMAGE_ALIGNMENTS = ['left', 'center', 'wide', 'full'] as const;
export type ImageAlignment = (typeof IMAGE_ALIGNMENTS)[number];

export function isImageAlignment(value: unknown): value is ImageAlignment {
  return (IMAGE_ALIGNMENTS as readonly unknown[]).includes(value);
}

/** Positive integer pixel width or null — the only width the node accepts. */
export function readImageWidth(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.round(value) : null;
  }
  if (typeof value !== 'string' || value.length === 0) {
    return null;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export const MonikiImage = Image.extend({
  addAttributes() {
    const inherited = this.parent?.() ?? {};
    return {
      ...inherited,
      // The base spec stores the width unrendered; Moniki keeps it in px and
      // paints both the HTML attribute and the inline style.
      width: {
        default: null,
        parseHTML: (element) => readImageWidth(element.getAttribute('width')),
        renderHTML: (attributes) => {
          const width = readImageWidth(attributes['width']);
          return width === null ? {} : { width: String(width), style: `width: ${width}px` };
        },
      },
      attachmentId: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-attachment-id'),
        renderHTML: (attributes) =>
          typeof attributes['attachmentId'] === 'string'
            ? { 'data-attachment-id': attributes['attachmentId'] }
            : {},
      },
      align: {
        default: null,
        parseHTML: (element) =>
          isImageAlignment(element.closest('figure')?.getAttribute('data-align'))
            ? element.closest('figure')?.getAttribute('data-align')
            : null,
        // Rendered on the figure element, not as an attribute on the img.
        renderHTML: () => ({}),
      },
      caption: {
        default: null,
        parseHTML: (element) => {
          const text = element.closest('figure')?.querySelector('figcaption')?.textContent ?? '';
          return text.trim() === '' ? null : text.trim();
        },
        // Rendered as the figcaption child, not as an attribute.
        renderHTML: () => ({}),
      },
    };
  },

  renderHTML({ node, HTMLAttributes }) {
    // src/alt/width/attachment-id land on the img through getRenderedAttributes
    // (this is where the base extension puts them); figure carries the
    // placement and the caption.
    const figure: Record<string, unknown> = { class: 'editor-image' };
    if (isImageAlignment(node.attrs['align'])) {
      figure['data-align'] = node.attrs['align'];
    }
    const children: DOMOutputSpec[] = [
      // loading="lazy" per card 22b ("Read view: images lazy-loaded").
      ['img', mergeAttributes(this.options.HTMLAttributes, { loading: 'lazy' }, HTMLAttributes)],
    ];
    const caption: unknown = node.attrs['caption'];
    if (typeof caption === 'string' && caption !== '') {
      children.push(['figcaption', {}, caption]);
    }
    return ['figure', figure, ...children];
  },
});
