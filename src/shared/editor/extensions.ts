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
import { MonikiBpmn } from './bpmn.js';
import { MonikiColumn, MonikiColumns } from './columns.js';
import { DetailsContent, DetailsSummary, MonikiDetails } from './details.js';
import { MonikiImage } from './image.js';
import { MonikiMermaid } from './mermaid.js';
import { MonikiPanel } from './panel.js';
import { MonikiStatus } from './status.js';
import { MonikiToc } from './toc.js';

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
 * module-global anyway, and `common` is the standard language set. The web
 * client registers further grammars into it lazily (card 26,
 * `code-languages.ts`). */
export const lowlight = createLowlight(common);

export interface CoreExtensionsOptions {
  /** Heading levels the schema accepts; default {@link HEADING_LEVELS}.
   * Card V8: the vault editor widens this to 1–6 because Markdown carries
   * `#####`/`######` while space pages stay at 1–4 (docs/spec/04). */
  headingLevels?: number[];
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
  /** Node view factory for the toc block (card 26): it renders the live
   * heading list of the document. Every web surface passes one; DOM-less
   * consumers render the empty container markup. */
  tocNodeView?: NodeViewRenderer;
  /** Node view factory for the mermaid block (card 26): split editor
   * (source + debounced preview) and rendered SVG in the read view. */
  mermaidNodeView?: NodeViewRenderer;
  /** Node view factory for the bpmn block (card D7): split editor with
   * debounced server validation and the bpmn-js viewer in the read view. */
  bpmnNodeView?: NodeViewRenderer;
  /** Node view factory for the code block (card 26): adds the language
   * picker (edit) and the copy button (read) around the highlighted code. */
  codeBlockNodeView?: NodeViewRenderer;
  /** Node view factory for the two columns (card U3): only the editing web
   * surface passes one (the empty-column placeholder). The read-only view
   * and every DOM-less consumer render the plain `div.editor-columns`
   * markup of `columns.ts`. */
  columnsNodeView?: NodeViewRenderer;
}

function headingExtension(options: CoreExtensionsOptions): Extensions[number] {
  // The widened list is validated by the Markdown side (parse clamps levels
  // to 1-6), so the cast over the local union is deliberate.
  const heading = Heading.configure({
    levels: (options.headingLevels ?? HEADING_LEVELS) as number[] as Level[],
  });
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
  // Same seam for the code block (card 26): the web surfaces wrap the
  // highlighted `pre` in the language picker / copy button bar.
  const codeBlock =
    options.codeBlockNodeView === undefined
      ? CodeBlockLowlight.configure({ lowlight, defaultLanguage: null })
      : CodeBlockLowlight.configure({ lowlight, defaultLanguage: null }).extend({
          addNodeView: () => options.codeBlockNodeView ?? null,
        });
  const toc =
    options.tocNodeView === undefined
      ? MonikiToc
      : MonikiToc.extend({ addNodeView: () => options.tocNodeView ?? null });
  const mermaid =
    options.mermaidNodeView === undefined
      ? MonikiMermaid
      : MonikiMermaid.extend({ addNodeView: () => options.mermaidNodeView ?? null });
  // Same seam for the BPMN block (card D7): the web surfaces get the
  // bpmn-js NodeView; every other consumer keeps the fallback render.
  const bpmn =
    options.bpmnNodeView === undefined
      ? MonikiBpmn
      : MonikiBpmn.extend({ addNodeView: () => options.bpmnNodeView ?? null });
  // Same seam for the two columns (card U3): each column gets the
  // placeholder NodeView in the editing surface; every other consumer
  // renders the plain two-div layout.
  const column =
    options.columnsNodeView === undefined
      ? MonikiColumn
      : MonikiColumn.extend({ addNodeView: () => options.columnsNodeView ?? null });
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
    codeBlock,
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
    // Custom blocks B (docs/spec/04, card 26): the table of contents and the
    // mermaid diagram block.
    toc,
    mermaid,
    // The BPMN diagram block (docs/spec/12, cards D5–D7): the web surfaces
    // render the bpmn-js viewer through the NodeView; every other consumer
    // keeps the fallback render (source as code).
    bpmn,
    // The two columns block (docs/spec/04, card U3): fixed 50/50 layout,
    // nesting of column blocks excluded by COLUMN_CONTENT.
    MonikiColumns,
    column,
    BlockId,
  ];
}
