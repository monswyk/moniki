import type { Editor, Range } from '@tiptap/core';
import { Extension } from '@tiptap/core';
import { shift, size } from '@floating-ui/dom';
import { PluginKey, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import Suggestion, { type SuggestionProps } from '@tiptap/suggestion';
import type { TFunction } from 'i18next';
import { emptyColumnsContent } from '../../shared/editor/columns.js';
import type { PanelKind } from '../../shared/editor/panel.js';

/**
 * Slash menu (docs/spec/04 "Editing UX", card 20; grid layout card U2):
 * typing `/` at the start of a line or after a space opens a filterable
 * grid of core blocks grouped into the category columns Text, Lists,
 * Blocks, Panels and Media — every entry visible without scrolling on a
 * 1280×720 window, columns wrapping on narrower windows. Up/Down move
 * within a column, Left/Right across columns, Enter inserts, Esc closes.
 * Built on `@tiptap/suggestion` (MIT) whose popup anchoring runs on
 * Floating UI (`@floating-ui/dom`, MIT) through the `mount` helper with
 * flip (above/below) and shift (never clipped at the horizontal edges);
 * the popup itself is a small imperative listbox, so the editor lifecycle
 * stays independent from React while the menu is open. The plugin's
 * default `allowedPrefixes` (empty prefix or a space before the `/`) is
 * exactly the "line start or after a space" rule of the card.
 */

/** One menu entry: `title` drives the display, `id` the keyword filter
 * (card U2 — the id is the canonical English keyword of the block). */
export interface SlashItem {
  id: string;
  title: string;
  run: (editor: Editor, range: Range) => void;
}

/** Actions the Image/File entries delegate to (card 22b): opening the file
 * picker of the media upload extension. Without them the entries are not
 * offered — an editor without an upload context has no page to attach to. */
export interface SlashMediaActions {
  pickImage: (editor: Editor) => void;
  pickFile: (editor: Editor) => void;
  /** Vault editors offer "Properties" (card V8b): creates the frontmatter
   * block when the file has none. Without it the entry is not offered. */
  openProperties?: (editor: Editor) => void;
}

/** Panel entry of card 25: the kind is the only difference between the four
 * rows, so the insert logic is one helper. The panel starts with a single
 * empty paragraph — its content expression requires at least one block. */
function panelSlashRun(kind: PanelKind): (editor: Editor, range: Range) => void {
  return (editor, range) =>
    editor
      .chain()
      .focus()
      .deleteRange(range)
      .insertContent({ type: 'panel', attrs: { kind }, content: [{ type: 'paragraph' }] })
      .run();
}

/** The block set of card 20 plus the table of card 22; the Image and File
 * entries of card 22b join when a media upload context is present. Every
 * entry only uses extensions from the shared schema, so what the menu
 * inserts always validates server-side. */
export function slashItems(t: TFunction, media?: SlashMediaActions): SlashItem[] {
  const items: SlashItem[] = [
    {
      id: 'heading1',
      title: t('editor:heading1'),
      run: (editor, range) =>
        editor.chain().focus().deleteRange(range).toggleHeading({ level: 1 }).run(),
    },
    {
      id: 'heading2',
      title: t('editor:heading2'),
      run: (editor, range) =>
        editor.chain().focus().deleteRange(range).toggleHeading({ level: 2 }).run(),
    },
    {
      id: 'heading3',
      title: t('editor:heading3'),
      run: (editor, range) =>
        editor.chain().focus().deleteRange(range).toggleHeading({ level: 3 }).run(),
    },
    {
      id: 'heading4',
      title: t('editor:heading4'),
      run: (editor, range) =>
        editor.chain().focus().deleteRange(range).toggleHeading({ level: 4 }).run(),
    },
    {
      id: 'bulletList',
      title: t('editor:bulletList'),
      run: (editor, range) => editor.chain().focus().deleteRange(range).toggleBulletList().run(),
    },
    {
      id: 'orderedList',
      title: t('editor:orderedList'),
      run: (editor, range) => editor.chain().focus().deleteRange(range).toggleOrderedList().run(),
    },
    {
      id: 'taskList',
      title: t('editor:taskList'),
      run: (editor, range) => editor.chain().focus().deleteRange(range).toggleTaskList().run(),
    },
    {
      id: 'quote',
      title: t('editor:quote'),
      run: (editor, range) => editor.chain().focus().deleteRange(range).toggleBlockquote().run(),
    },
    {
      id: 'codeBlock',
      title: t('editor:codeBlock'),
      run: (editor, range) => editor.chain().focus().deleteRange(range).toggleCodeBlock().run(),
    },
    {
      id: 'divider',
      title: t('editor:divider'),
      run: (editor, range) => editor.chain().focus().deleteRange(range).setHorizontalRule().run(),
    },
    {
      // Card 22: the 3×3 starting table with a header row, exactly what the
      // insertTable command's defaults describe.
      id: 'table',
      title: t('editor:table'),
      run: (editor, range) =>
        editor
          .chain()
          .focus()
          .deleteRange(range)
          .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
          .run(),
    },
    {
      // Card 26: the empty atom derives its list from the document, so the
      // insert needs no content and no caret placement beyond focus.
      id: 'toc',
      title: t('editor:toc'),
      run: (editor, range) =>
        editor.chain().focus().deleteRange(range).insertContent({ type: 'toc' }).run(),
    },
    {
      // Card U3: the two columns block — exactly two columns, each with one
      // empty paragraph (the content expression's minimum). Like the section
      // entry above, the caret is placed by scanning the inserted node from
      // the insert point: it belongs in the LEFT column so the next
      // keystrokes and `/` land there.
      id: 'twoColumn',
      title: t('editor:twoColumn'),
      run: (editor, range) =>
        editor
          .chain()
          .focus()
          .deleteRange(range)
          .insertContent(emptyColumnsContent())
          .command(({ tr }) => {
            let caret = -1;
            tr.doc.descendants((node, pos) => {
              if (caret === -1 && pos >= range.from && node.type.name === 'column') {
                caret = pos + 2; // into the column's first paragraph
              }
              return caret === -1;
            });
            if (caret === -1) {
              return false;
            }
            tr.setSelection(TextSelection.near(tr.doc.resolve(caret), 1));
            return true;
          })
          .run(),
    },
    // Card 25: the four panel kinds, the collapsible section and the status
    // badge. Every insert builds schema-valid JSON, so what the menu offers
    // always survives server-side validation and the Yjs sync.
    { id: 'panelInfo', title: t('editor:panelInfo'), run: panelSlashRun('info') },
    { id: 'panelNote', title: t('editor:panelNote'), run: panelSlashRun('note') },
    { id: 'panelWarning', title: t('editor:panelWarning'), run: panelSlashRun('warning') },
    { id: 'panelSuccess', title: t('editor:panelSuccess'), run: panelSlashRun('success') },
    {
      // Card 26: the diagram starts with empty source — the split view then
      // shows an empty preview until the first valid diagram text.
      id: 'mermaid',
      title: t('editor:mermaid'),
      run: (editor, range) =>
        editor.chain().focus().deleteRange(range).insertContent({ type: 'mermaid' }).run(),
    },
    {
      // Card D7: same empty-start doctrine as mermaid; the server validates
      // the first source the user types before it enters the document.
      id: 'bpmn',
      title: t('editor:bpmn'),
      run: (editor, range) =>
        editor.chain().focus().deleteRange(range).insertContent({ type: 'bpmn' }).run(),
    },
    {
      // Fresh sections start open (card 25); the caret lands in the summary
      // so the first keystrokes name the section.
      id: 'details',
      title: t('editor:details'),
      run: (editor, range) =>
        editor
          .chain()
          .focus()
          .deleteRange(range)
          .insertContent({
            type: 'details',
            attrs: { open: true },
            content: [
              { type: 'detailsSummary' },
              { type: 'detailsContent', content: [{ type: 'paragraph' }] },
            ],
          })
          // The caret belongs in the new section's summary, so the first
          // keystrokes name it. Locating it by position math would depend on
          // where `insertContent` landed the node; scanning from the insert
          // point onwards does not.
          .command(({ tr }) => {
            let caret = -1;
            tr.doc.descendants((node, pos) => {
              if (caret === -1 && pos >= range.from && node.type.name === 'detailsSummary') {
                caret = pos + 1;
              }
              return caret === -1;
            });
            if (caret === -1) {
              return false;
            }
            tr.setSelection(TextSelection.near(tr.doc.resolve(caret), 1));
            return true;
          })
          .run(),
    },
    {
      // The inline pill is inserted with a placeholder word; its text and
      // colour are edited in the click popover (card 25).
      id: 'status',
      title: t('editor:status'),
      run: (editor, range) =>
        editor
          .chain()
          .focus()
          .deleteRange(range)
          .insertContent({ type: 'status', attrs: { text: t('editor:status'), color: 'grey' } })
          .run(),
    },
  ];
  if (media !== undefined) {
    // Card 22b: both entries clear the slash text first, then open the
    // picker; the upload itself belongs to the mediaUpload extension.
    items.push(
      {
        id: 'image',
        title: t('editor:image'),
        run: (editor, range) => {
          editor.chain().focus().deleteRange(range).run();
          media.pickImage(editor);
        },
      },
      {
        id: 'file',
        title: t('editor:file'),
        run: (editor, range) => {
          editor.chain().focus().deleteRange(range).run();
          media.pickFile(editor);
        },
      },
    );
    if (media.openProperties !== undefined) {
      const open = media.openProperties;
      // vault editors only (card V8b): a file without frontmatter gets its
      // properties row through this entry
      items.push({
        id: 'properties',
        title: t('vaults:propertiesSlash'),
        run: (editor, range) => {
          editor.chain().focus().deleteRange(range).run();
          open(editor);
        },
      });
    }
  }
  return items;
}

/** Popup geometry: U2's grid row is a 32 px icon tile plus the title — the
 * 12 px hints below became the row's tooltip. Paths follow the screen's
 * stroke-2 round-cap style — `table`, `image`, the lists and the code block
 * are the screen's own `tools` geometry; the rest draw the same idea. */
const SLASH_ICONS: Record<string, string[]> = {
  heading1: ['M6 5v14M18 5v14M6 12h12'],
  heading2: ['M6 5v14M18 5v14M6 12h12'],
  heading3: ['M6 5v14M18 5v14M6 12h12'],
  heading4: ['M6 5v14M18 5v14M6 12h12'],
  bulletList: ['M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01'],
  orderedList: ['M10 6h10M10 12h10M10 18h10M4 4v4M3 18h3l-3 3h3'],
  taskList: ['M4 5h5v5H4zM13 7h7M4 14h5v5H4zM13 16h7'],
  quote: ['M5 5v14', 'M10 8h10M10 12h10M10 16h6'],
  codeBlock: ['m9 8-5 4 5 4M15 8l5 4-5 4'],
  divider: ['M4 12h16'],
  table: ['M3 5h18v14H3zM3 10h18M9 5v14'],
  image: ['M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01'],
  file: ['M13 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z', 'M13 3v6h6'],
  // Card 25. The Info-Panel glyph is the exact path of Editor.dc.html L125;
  // the kind variants follow its round-badge language.
  panelInfo: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5M12 8h.01'],
  panelNote: ['M5 4h14v16H5z', 'M9 9h6M9 13h4'],
  panelWarning: ['M12 4 3 19h18zM12 10v4M12 17h.01'],
  panelSuccess: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'm8.5 12 2.5 2.5 4.5-5'],
  details: ['m6 9 6 6 6-6'],
  status: ['M7 5h10a5 5 0 0 1 0 14H7a5 5 0 0 1 0-14z'],
  // Card 26. Both glyphs are the exact paths of the Editor.dc.html slash
  // rows "Inhaltsverzeichnis" and "Diagramm".
  toc: ['M4 6h16M8 12h12M8 18h12'],
  mermaid: ['M4 4h6v6H4zM14 14h6v6h-6zM10 7h4v10'],
  // Card D7: the BPMN vocabulary in the same stroke language — a round
  // event, a task rectangle and the sequence flow between them.
  bpmn: ['M3 15a3 3 0 1 0 6 0a3 3 0 1 0-6 0M13 5h7v5h-7zM9 13.5 13 9.5'],
  // Card U3: the two equal halves of the layout block, drawn in the same
  // stroke language as the `table` glyph.
  twoColumn: ['M4 5h7v14H4zM13 5h7v14h-7z'],
};

/** Hint line of each row — the `editor:*` key of the 12 px muted text.
 * The keys reach `t()` through the map lookup, hence the declaration line. */
// i18n-keys: editor:hintHeading1 editor:hintHeading2 editor:hintHeading3 editor:hintHeading4 editor:hintBulletList editor:hintOrderedList editor:hintTaskList editor:hintQuote editor:hintCodeBlock editor:hintDivider editor:hintTable editor:hintImage editor:hintFile editor:hintPanelInfo editor:hintPanelNote editor:hintPanelWarning editor:hintPanelSuccess editor:hintDetails editor:hintStatus editor:hintToc editor:hintMermaid editor:hintBpmn editor:hintTwoColumn
const SLASH_HINT_KEYS: Record<string, string> = {
  heading1: 'editor:hintHeading1',
  heading2: 'editor:hintHeading2',
  heading3: 'editor:hintHeading3',
  heading4: 'editor:hintHeading4',
  bulletList: 'editor:hintBulletList',
  orderedList: 'editor:hintOrderedList',
  taskList: 'editor:hintTaskList',
  quote: 'editor:hintQuote',
  codeBlock: 'editor:hintCodeBlock',
  divider: 'editor:hintDivider',
  table: 'editor:hintTable',
  image: 'editor:hintImage',
  file: 'editor:hintFile',
  // Card 25. The Info-Panel hint is the translated screen copy of
  // Editor.dc.html L125 ("Hinweis, Warnung, Erfolg") — the screen entry
  // names the whole kind family the four rows stand for.
  panelInfo: 'editor:hintPanelInfo',
  panelNote: 'editor:hintPanelNote',
  panelWarning: 'editor:hintPanelWarning',
  panelSuccess: 'editor:hintPanelSuccess',
  details: 'editor:hintDetails',
  status: 'editor:hintStatus',
  // Card 26. The toc hint is the translated screen copy of the
  // "Inhaltsverzeichnis" row ("Überschriften dieser Seite"); the Diagramm
  // row's hint is the library name itself.
  toc: 'editor:hintToc',
  mermaid: 'editor:hintMermaid',
  // Card D7.
  bpmn: 'editor:hintBpmn',
  // Card U3.
  twoColumn: 'editor:hintTwoColumn',
};

/** Fills one slash row with icon tile + title (plain DOM APIs keep the
 * imperative renderer React-free; markup per Editor.dc.html slash rows —
 * card U2 moves the 12 px hint out of the row into the `title` tooltip,
 * which the renderer sets). */
function fillSlashRow(row: HTMLElement, title: string, iconPaths: string[]): void {
  const tile = document.createElement('span');
  tile.className = 'slash-menu__tile';
  tile.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  for (const d of iconPaths) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  tile.appendChild(svg);
  const col = document.createElement('span');
  col.className = 'slash-menu__col';
  const titleEl = document.createElement('span');
  titleEl.className = 'slash-menu__title';
  titleEl.textContent = title;
  col.append(titleEl);
  row.append(tile, col);
}

/** Substring filter on the canonical English id, case-insensitive; empty
 * query keeps all. Card U2 fixes the semantics: the filter answers a
 * keyword ("tab" → the table alone), so it matches the entry ids, not the
 * translated titles — a title filter would answer "tab" with the table AND
 * the "Table of contents", which the card excludes. The ids are the
 * English block keywords the Editor.dc.html rows teach the user. */
export function filterSlashItems(items: SlashItem[], query: string): SlashItem[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') {
    return items;
  }
  return items.filter((item) => item.id.toLowerCase().includes(needle));
}

/** One category column of the grid (card U2): heading label key plus the
 * entries belonging to it, in menu order. */
export interface SlashCategory {
  id: string;
  labelKey: string;
  items: SlashItem[];
}

/** The category grid of card U2: column order and the entry order within
 * each column. Every id must appear exactly once, otherwise the entry
 * silently disappears from the grid (the unit test guards this). */
// i18n-keys: editor:catText editor:catLists editor:catBlocks editor:catPanels editor:catMedia
const SLASH_CATEGORIES: readonly { id: string; labelKey: string; itemIds: string[] }[] = [
  {
    id: 'text',
    labelKey: 'editor:catText',
    itemIds: ['heading1', 'heading2', 'heading3', 'heading4', 'quote', 'codeBlock'],
  },
  { id: 'lists', labelKey: 'editor:catLists', itemIds: ['bulletList', 'orderedList', 'taskList'] },
  {
    id: 'blocks',
    labelKey: 'editor:catBlocks',
    itemIds: ['table', 'twoColumn', 'toc', 'divider', 'details', 'mermaid', 'bpmn', 'status'],
  },
  {
    id: 'panels',
    labelKey: 'editor:catPanels',
    itemIds: ['panelInfo', 'panelNote', 'panelWarning', 'panelSuccess'],
  },
  { id: 'media', labelKey: 'editor:catMedia', itemIds: ['image', 'file'] },
];

/** Groups a (filtered) item list into the category columns, dropping the
 * empty ones — the compact filtered view of card U2. */
export function groupSlashItems(items: SlashItem[]): SlashCategory[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const columns: SlashCategory[] = [];
  for (const category of SLASH_CATEGORIES) {
    const column = category.itemIds
      .map((id) => byId.get(id))
      .filter((item): item is SlashItem => item !== undefined);
    if (column.length > 0) {
      columns.push({ id: category.id, labelKey: category.labelKey, items: column });
    }
  }
  return columns;
}

/** Dedicated plugin key so tests (and later the collaboration card) can
 * address this suggestion instance without guessing the default. */
export const SLASH_MENU_KEY = new PluginKey('monikiSlashMenu');

interface SlashRenderer {
  onStart: (props: SuggestionProps<SlashItem, SlashItem>) => void;
  onUpdate: (props: SuggestionProps<SlashItem, SlashItem>) => void;
  onKeyDown: (props: { view: EditorView; event: KeyboardEvent; range: Range }) => boolean;
  onExit: () => void;
}

/**
 * The popup renderer. `props.mount` (from `@tiptap/suggestion`) attaches the
 * element and keeps it pinned to the `/` anchor through Floating UI; the
 * renderer owns only content, selection and keyboard handling. Card U2
 * renders the entries as category columns (Text, Lists, Blocks, Panels,
 * Media): the selection is a flat index whose column/row position drives
 * the 2D arrow navigation. Esc is closed by the plugin itself (it calls
 * `onKeyDown` once and then exits), which tears the element down through
 * `onExit`.
 */
function createSlashRenderer(t: TFunction): SlashRenderer {
  let element: HTMLDivElement | null = null;
  let unmount: (() => void) | null = null;
  let columns: SlashCategory[] = [];
  let flat: SlashItem[] = [];
  /** Flat index of the first row of each column (`locate` in reverse). */
  let columnStarts: number[] = [];
  let selected = 0;
  let runSelected: ((index: number) => void) | null = null;

  /** Column/row position of a flat index inside the grid. */
  const locate = (index: number): { column: number; row: number } => {
    let column = 0;
    while (column + 1 < columnStarts.length && index >= columnStarts[column + 1]!) {
      column += 1;
    }
    return { column, row: index - columnStarts[column]! };
  };

  /**
   * Review round 1: at a short window the clamped popup scrolls internally
   * (last resort), so every row has to stay REACHABLE — after a repaint
   * (which resets `scrollTop`) bring the selected row back into the scroll
   * viewport. In a fitting popup (the 1280×720 case) the row is already
   * inside and nothing moves.
   */
  const revealSelected = (): void => {
    if (element === null) {
      return;
    }
    const row = element.querySelector<HTMLElement>('.slash-menu__item.is-selected');
    if (row === null) {
      return;
    }
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    if (top < element.scrollTop) {
      element.scrollTop = top;
    } else if (bottom > element.scrollTop + element.clientHeight) {
      element.scrollTop = bottom - element.clientHeight;
    }
  };

  /** Re-groups a (filtered) item list and resets the selection to its top. */
  const setItems = (items: SlashItem[]): void => {
    columns = groupSlashItems(items);
    columnStarts = [];
    flat = [];
    for (const column of columns) {
      columnStarts.push(flat.length);
      flat.push(...column.items);
    }
    selected = 0;
  };

  const paint = (): void => {
    if (element === null) {
      return;
    }
    element.replaceChildren();
    columns.forEach((category, columnIndex) => {
      const wrapper = document.createElement('div');
      wrapper.className = 'slash-menu__column';
      wrapper.setAttribute('role', 'group');
      const label = t(category.labelKey);
      wrapper.setAttribute('aria-label', label);
      wrapper.dataset['slashCategory'] = category.id;
      const heading = document.createElement('div');
      heading.className = 'slash-menu__category';
      heading.setAttribute('aria-hidden', 'true');
      heading.textContent = label;
      wrapper.appendChild(heading);
      category.items.forEach((item, row) => {
        const index = columnStarts[columnIndex]! + row;
        const rowEl = document.createElement('button');
        rowEl.type = 'button';
        rowEl.className = index === selected ? 'slash-menu__item is-selected' : 'slash-menu__item';
        rowEl.setAttribute('role', 'option');
        rowEl.setAttribute('aria-selected', String(index === selected));
        // Card U2: the hint text of the row lives in the native tooltip so
        // the columns stay narrow enough for the viewport-wide grid.
        rowEl.title = t(SLASH_HINT_KEYS[item.id] ?? 'editor:slashMenuLabel');
        fillSlashRow(rowEl, item.title, SLASH_ICONS[item.id] ?? []);
        // mousedown with preventDefault keeps the editor selection alive.
        rowEl.addEventListener('mousedown', (event) => {
          event.preventDefault();
          runSelected?.(index);
        });
        // Hovering highlights: the pointer takes over the selection.
        rowEl.addEventListener('mouseenter', () => {
          if (selected !== index) {
            selected = index;
            paint();
          }
        });
        wrapper.appendChild(rowEl);
      });
      element?.appendChild(wrapper);
    });
    element.style.display = flat.length > 0 ? '' : 'none';
    revealSelected();
  };

  const destroy = (): void => {
    unmount?.();
    unmount = null;
    element?.remove();
    element = null;
    columns = [];
    flat = [];
    columnStarts = [];
    selected = 0;
    runSelected = null;
  };

  return {
    onStart: (props) => {
      element = document.createElement('div');
      element.className = 'slash-menu';
      element.setAttribute('role', 'listbox');
      element.setAttribute('aria-label', t('editor:slashMenuLabel'));
      setItems(props.items);
      runSelected = (index) => {
        const item = flat[index];
        if (item !== undefined) {
          props.command(item);
        }
      };
      unmount = props.mount(element);
      paint();
    },
    onUpdate: (props) => {
      setItems(props.items);
      runSelected = (index) => {
        const item = flat[index];
        if (item !== undefined) {
          props.command(item);
        }
      };
      paint();
    },
    onKeyDown: ({ event }) => {
      if (flat.length === 0) {
        return false;
      }
      const { column, row } = locate(selected);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        // Vertical stays inside the column and clamps at its ends (card U2).
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const next = row + delta;
        if (next >= 0 && next < columns[column]!.items.length) {
          selected += delta;
        }
        paint();
        return true;
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        // Horizontal crosses columns, keeping the row (clamped to the
        // height of the target column).
        event.preventDefault();
        const delta = event.key === 'ArrowRight' ? 1 : -1;
        const target = column + delta;
        if (target >= 0 && target < columns.length) {
          const targetRow = Math.min(row, columns[target]!.items.length - 1);
          selected = columnStarts[target]! + targetRow;
        }
        paint();
        return true;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        runSelected?.(selected);
        return true;
      }
      return false;
    },
    onExit: destroy,
  };
}

/**
 * The slash menu extension. `t` enters the translated labels; the extension
 * is created per editor instance together with the other page-editor
 * extensions, so a language switch simply rebuilds the editor.
 */
export function SlashMenu(
  t: TFunction,
  media?: SlashMediaActions,
  /** Card V8: contexts whose document format cannot carry certain blocks
   * pass their ids here; hidden items neither appear nor run, while their
   * keyboard shortcuts stay alive for text the user pastes in. */
  hiddenIds?: readonly string[],
): Extension {
  return Extension.create({
    name: 'slashMenu',
    addProseMirrorPlugins() {
      const items = slashItems(t, media).filter(
        (item) => hiddenIds === undefined || !hiddenIds.includes(item.id),
      );
      return [
        Suggestion<SlashItem, SlashItem>({
          editor: this.editor,
          pluginKey: SLASH_MENU_KEY,
          char: '/',
          items: ({ query }) => filterSlashItems(items, query ?? ''),
          command: ({ editor, range, props }) => props.run(editor, range),
          // Card U2 positioning: the plugin's own `flip` lifts the popup
          // above the caret when the grid does not fit below. `size` then
          // caps the popup at the room the MORE generous side of the caret
          // has (review round 1: at 820×720 the wrapped grid fitted neither
          // side, flip stayed passive and the popup grew 212 px past the
          // viewport bottom). Capping at the current placement's space
          // would pre-empt flip's re-measure on the next autoUpdate pass
          // (a still-fitting grid silently turned into a scrollbar), and a
          // negative cap is an invalid declaration browsers drop — so clamp
          // both sides to the caret rect and keep a two-row floor. `shift`
          // (after size, per the floating-ui recommended order) contains
          // whatever remains inside the viewport. When even the capped
          // height is too short for the wrapped grid, `overflow: auto`
          // gives the last-resort scrollbar.
          floatingUi: {
            middleware: [
              size({
                apply: ({ rects, elements }) => {
                  const ref = rects.reference; // page coords: {x,y,width,height}
                  const el = elements.floating as HTMLElement;
                  const win = el.ownerDocument.defaultView;
                  const caretTop = ref.y - (win?.scrollY ?? 0);
                  const caretBottom = caretTop + ref.height;
                  const roomBelow = (win?.innerHeight ?? 0) - caretBottom - 12;
                  const roomAbove = caretTop - 12;
                  const cap = Math.max(Math.max(roomBelow, roomAbove), 96);
                  Object.assign(el.style, { maxHeight: `${cap}px` });
                  // Density fallback (card U3): the U2 acceptance criterion
                  // promises every entry visible without scrolling; with the
                  // 22nd entry the tallest column outgrew the room on the
                  // default caret line. When the capped popup cannot show
                  // its content, the whole grid compacts once (latched —
                  // removing it again would oscillate with the measurement)
                  // instead of scrolling.
                  if (el.scrollHeight > cap && el.dataset['slashDense'] === undefined) {
                    el.dataset['slashDense'] = '1';
                  }
                },
              }),
              shift({ padding: 8 }),
            ],
          },
          // After Esc the same `/` may open the menu again right away — the
          // dismissal is per-open, not per-position. But ONLY a document
          // change re-opens it: an unconditional `true` let every passive
          // autosave/collab transaction re-activate the menu on the still
          // present `/` text, so a dismissed popup could pop up unasked and
          // swallow the next click (review round 1 theme-toggle flake).
          shouldResetDismissed: ({ transaction }) => transaction.docChanged,
          render: () => createSlashRenderer(t),
        }),
      ];
    },
  });
}
