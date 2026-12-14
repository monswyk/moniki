import type { Editor, Range } from '@tiptap/core';
import { Extension } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import Suggestion, { type SuggestionProps } from '@tiptap/suggestion';
import type { TFunction } from 'i18next';

/**
 * Slash menu (docs/spec/04 "Editing UX", card 20): typing `/` at the start
 * of a line or after a space opens a filterable list of core blocks, moved
 * with the arrow keys, inserted with Enter, dismissed with Esc. Built on
 * `@tiptap/suggestion` (MIT) whose popup anchoring runs on Floating UI
 * (`@floating-ui/dom`, MIT) through the `mount` helper — the popup itself is
 * a small imperative listbox, so the editor lifecycle stays independent from
 * React while the menu is open. The plugin's default `allowedPrefixes`
 * (empty prefix or a space before the `/`) is exactly the "line start or
 * after a space" rule of the card.
 */

/** One menu entry: the translated label drives both display and filtering. */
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
  }
  return items;
}

/** Substring filter on the label, case-insensitive; empty query keeps all. */
export function filterSlashItems(items: SlashItem[], query: string): SlashItem[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') {
    return items;
  }
  return items.filter((item) => item.title.toLowerCase().includes(needle));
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
 * renderer owns only content, selection and keyboard handling. Esc is closed
 * by the plugin itself (it calls `onKeyDown` once and then exits), which
 * tears the element down through `onExit`.
 */
function createSlashRenderer(t: TFunction): SlashRenderer {
  let element: HTMLDivElement | null = null;
  let unmount: (() => void) | null = null;
  let items: SlashItem[] = [];
  let selected = 0;
  let runSelected: ((index: number) => void) | null = null;

  const paint = (): void => {
    if (element === null) {
      return;
    }
    element.replaceChildren();
    items.forEach((item, index) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = index === selected ? 'slash-menu__item is-selected' : 'slash-menu__item';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(index === selected));
      row.textContent = item.title;
      // mousedown with preventDefault keeps the editor selection alive.
      row.addEventListener('mousedown', (event) => {
        event.preventDefault();
        runSelected?.(index);
      });
      element?.appendChild(row);
    });
    element.style.display = items.length > 0 ? '' : 'none';
  };

  const destroy = (): void => {
    unmount?.();
    unmount = null;
    element?.remove();
    element = null;
    items = [];
    selected = 0;
    runSelected = null;
  };

  return {
    onStart: (props) => {
      element = document.createElement('div');
      element.className = 'slash-menu';
      element.setAttribute('role', 'listbox');
      element.setAttribute('aria-label', t('editor:slashMenuLabel'));
      items = props.items;
      selected = 0;
      runSelected = (index) => {
        const item = items[index];
        if (item !== undefined) {
          props.command(item);
        }
      };
      unmount = props.mount(element);
      paint();
    },
    onUpdate: (props) => {
      items = props.items;
      selected = 0;
      runSelected = (index) => {
        const item = items[index];
        if (item !== undefined) {
          props.command(item);
        }
      };
      paint();
    },
    onKeyDown: ({ event }) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (items.length === 0) {
          return false;
        }
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        selected = (selected + delta + items.length) % items.length;
        paint();
        return true;
      }
      if (event.key === 'Enter') {
        if (items.length === 0) {
          return false;
        }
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
export function SlashMenu(t: TFunction, media?: SlashMediaActions): Extension {
  return Extension.create({
    name: 'slashMenu',
    addProseMirrorPlugins() {
      const items = slashItems(t, media);
      return [
        Suggestion<SlashItem, SlashItem>({
          editor: this.editor,
          pluginKey: SLASH_MENU_KEY,
          char: '/',
          items: ({ query }) => filterSlashItems(items, query ?? ''),
          command: ({ editor, range, props }) => props.run(editor, range),
          // After Esc the same `/` may open the menu again right away — the
          // dismissal is per-open, not per-position.
          shouldResetDismissed: () => true,
          render: () => createSlashRenderer(t),
        }),
      ];
    },
  });
}
