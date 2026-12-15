import type { Extensions, NodeViewRenderer } from '@tiptap/core';
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight';
import Heading, { type Level } from '@tiptap/extension-heading';
import Highlight from '@tiptap/extension-highlight';
import StarterKit from '@tiptap/starter-kit';
import TaskItem from '@tiptap/extension-task-item';
import TaskList from '@tiptap/extension-task-list';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { common, createLowlight } from 'lowlight';
import { BlockId } from './blockId.js';
import { Attachment } from './attachment.js';
import { DetailsContent, DetailsSummary, MonikiDetails } from './details.js';
import { MonikiImage } from './image.js';
import { MonikiPanel } from './panel.js';
import { MonikiStatus } from './status.js';

/**
 * The shared editor schema (docs/spec/04 "Editor schema", card 19): one
 * extension list used by the web editor (card 20), the server (validation,
 * later collaboration and conversion) and the tests. Built exclusively from
 * MIT-licensed free packages — no TipTap Pro extensions. Tables joined with
 * card 22; the image and the inline attachment joined with card 22b; panels
 * and the other custom blocks follow with their own cards (25–26).
 */

/** Heading levels 1–4 (docs/spec/04). */
export const HEADING_LEVELS: Level[] = [1, 2, 3, 4];

/** Only external http(s) links for now; internal page links arrive with the
 * link-pick card and will widen this gate. */
const EXTERNAL_PROTOCOLS = ['http', 'https'];

/** One lowlight instance for every schema consumer — grammar registration is
 * module-global anyway, and `common` is the standard language set. */
const lowlight = createLowlight(common);

export interface CoreExtensionsOptions {
  /** `false` leaves undo/redo out of the schema — the collaboration view
   * replaces it with Yjs history (docs/spec/04, later card). Default: on. */
  history?: boolean;
  /** `true` renders headings with `id="<blockId>"` so read-only views get
   * stable anchor targets (card 19, `PageContent`). Default: off — the
   * editing surface keeps plain headings. */
  headingAnchorIds?: boolean;
  /** Node view factory for the image node (card 22b): only the editing web
   * surface passes one (resize handles, alignment, caption input). The
   * read-only view and every DOM-less consumer leave it unset and render the
   * plain `figure.editor-image` HTML. */
  imageNodeView?: NodeViewRenderer;
  /** Node view factory for the status node (card 25): only the editing web
   * surface passes one (the click popover). The read-only view renders the
   * plain `span.editor-status` pill. */
  statusNodeView?: NodeViewRenderer;
}

function headingExtension(options: CoreExtensionsOptions): Extensions[number] {
  const heading = Heading.configure({ levels: HEADING_LEVELS });
  if (options.headingAnchorIds !== true) {
    return heading;
  }
  // renderHTML only affects serialization, not the schema: blockId is
  // already rendered as data-block-id by the blockId extension, so the same
  // value becomes the anchor id for free.
  return heading.extend({
    renderHTML({ node, HTMLAttributes }) {
      const level = typeof node.attrs['level'] === 'number' ? node.attrs['level'] : 1;
      const blockId: unknown = HTMLAttributes['data-block-id'];
      const attributes =
        typeof blockId === 'string' && blockId !== ''
          ? { ...HTMLAttributes, id: blockId }
          : HTMLAttributes;
      return [`h${level}`, attributes, 0];
    },
  });
}

/** The single source of the Moniki editor schema. */
export function coreExtensions(options: CoreExtensionsOptions = {}): Extensions {
  // The editing surface injects the image NodeView (card 22b); without it
  // the node renders the figure/figcaption HTML of `image.ts`.
  const image =
    options.imageNodeView === undefined
      ? MonikiImage
      : MonikiImage.extend({ addNodeView: () => options.imageNodeView ?? null });
  // Same seam for the status pill (card 25): the editor gets the popover
  // NodeView, every other consumer renders the pill HTML.
  const status =
    options.statusNodeView === undefined
      ? MonikiStatus
      : MonikiStatus.extend({ addNodeView: () => options.statusNodeView ?? null });
  return [
    StarterKit.configure({
      // Heading is configured separately so the anchor-id rendering can be
      // switched on per consumer; codeBlock is replaced by the lowlight
      // variant below. Both StarterKit keys are therefore off here.
      heading: false,
      codeBlock: false,
      // Underline, strike, code, link, lists, blockquote, horizontalRule,
      // hardBreak, bold/italic, paragraph, text and document all ride the
      // StarterKit defaults; v3's StarterKit already contains Underline and
      // Link, so those need no extra package.
      undoRedo: options.history === false ? false : {},
      link: { protocols: EXTERNAL_PROTOCOLS },
    }),
    headingExtension(options),
    Highlight,
    TaskList,
    TaskItem.configure({ nested: true }),
    CodeBlockLowlight.configure({ lowlight, defaultLanguage: null }),
    // Tables (card 22, docs/spec/04): header rows are plain tableHeader
    // cells, column widths live in the cells' `colwidth` attr and the
    // column-resize plugin only runs while the editor is editable, so the
    // read-only view renders the stored widths without the interaction.
    // `renderWrapper` puts every table into a `div.tableWrapper` that the
    // styles turn into the horizontal scroll container of the spec.
    Table.configure({ resizable: true, renderWrapper: true }),
    TableRow,
    TableHeader,
    TableCell,
    // Images and inline attachment links (card 22b, docs/spec/04): uploaded
    // files are referenced by `attachmentId` and served through the
    // `attachments.get` route; external pasted image URLs keep their src.
    image,
    Attachment,
    // Custom blocks A (docs/spec/04): the panel arrived read-only with card
    // U6 and card 25 completed its schema (no nesting) and editing UX; the
    // collapsible section and the inline status badge joined with card 25.
    MonikiPanel,
    MonikiDetails,
    DetailsSummary,
    DetailsContent,
    status,
    BlockId,
  ];
}
