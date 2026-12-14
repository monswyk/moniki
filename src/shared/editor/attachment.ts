import { Node, mergeAttributes } from '@tiptap/core';
import type { DOMOutputSpec } from '@tiptap/pm/model';

/**
 * Inline attachment node (docs/spec/04 "Editor schema", card 22b): a file
 * that was uploaded through `attachments.upload` is referenced here by id
 * and rendered as a link to the `attachments.get` download route — icon,
 * filename and size, no separate block around it. The node stores no bytes;
 * deleting the attachment row leaves the link dead but the document valid.
 */

/** Public download route of one attachment (`attachments.get`, docs/spec/03). */
export function attachmentUrl(attachmentId: string, filename: string | null): string {
  const name = filename !== null && filename.length > 0 ? filename : 'file';
  return `/api/attachments/${encodeURIComponent(attachmentId)}/${encodeURIComponent(name)}`;
}

/** Compact human file size: "812 B", "24 kB", "3.6 MB" (units are universal,
 * so this needs no i18n — the card asks for the size, not a translated one). */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const oneDecimal = (value: number): string =>
    (Math.round(value * 10) / 10).toString().replace(/\.0$/, '');
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${oneDecimal(kb)} kB`;
  }
  return `${oneDecimal(kb / 1024)} MB`;
}

export const Attachment = Node.create({
  name: 'attachment',
  group: 'inline',
  inline: true,
  atom: true,

  addAttributes() {
    return {
      attachmentId: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-attachment-id'),
        renderHTML: (attributes) =>
          typeof attributes['attachmentId'] === 'string'
            ? { 'data-attachment-id': attributes['attachmentId'] }
            : {},
      },
      filename: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-filename'),
        renderHTML: (attributes) =>
          typeof attributes['filename'] === 'string'
            ? { 'data-filename': attributes['filename'] }
            : {},
      },
      size: {
        default: null,
        parseHTML: (element) => {
          const raw = element.getAttribute('data-size');
          const value = raw === null ? Number.NaN : Number(raw);
          return Number.isFinite(value) && value >= 0 ? value : null;
        },
        renderHTML: (attributes) =>
          typeof attributes['size'] === 'number' && Number.isFinite(attributes['size'])
            ? { 'data-size': String(attributes['size']) }
            : {},
      },
      mime: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-mime'),
        renderHTML: (attributes) =>
          typeof attributes['mime'] === 'string' ? { 'data-mime': attributes['mime'] } : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: 'a[data-attachment-id]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const attachmentId: unknown = node.attrs['attachmentId'];
    const filename: unknown = node.attrs['filename'];
    const size: unknown = node.attrs['size'];
    const label = typeof filename === 'string' && filename.length > 0 ? filename : 'file';
    const children: DOMOutputSpec[] = [
      // The icon is a masked shape (CSS) so it follows the text color in
      // light and dark themes without a second asset.
      ['span', { class: 'attachment-link__icon', 'aria-hidden': 'true' }],
      ['span', { class: 'attachment-link__name' }, label],
    ];
    if (typeof size === 'number') {
      children.push(['span', { class: 'attachment-link__size' }, formatFileSize(size)]);
    }
    if (typeof attachmentId !== 'string') {
      // Attachment row gone (deleted elsewhere): the chip stays visible but
      // cannot link anywhere.
      return [
        'span',
        mergeAttributes(HTMLAttributes, { class: 'attachment-link attachment-link--missing' }),
        ...children,
      ];
    }
    return [
      'a',
      mergeAttributes(HTMLAttributes, {
        class: 'attachment-link',
        href: attachmentUrl(attachmentId, typeof filename === 'string' ? filename : null),
      }),
      ...children,
    ];
  },
});
