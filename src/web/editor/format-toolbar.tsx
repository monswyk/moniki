import { Fragment, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Editor } from '@tiptap/core';
import { useTranslation } from 'react-i18next';
import { applyLinkPrompt } from './toolbar';

/**
 * The persistent formatting toolbar of Editor.dc.html (U7): 48 px bar on
 * `var(--side)` above the editor — block-type picker, separator, and icon
 * buttons for the marks and blocks that exist today (cards 20/22/22b).
 * The image button only appears when the editor has an upload context
 * (`onPickImage`), mirroring the slash menu's Image entry.
 *
 * Card B5: the block-type picker is a button + listbox, NOT a native
 * <select>. The toolbar pattern `onMouseDown preventDefault` (keep the
 * editor selection) is correct for buttons but fatal on a native <select>:
 * it cancels the picker opening, so the control was mouse-inert in a real
 * browser. The listbox is portalled to <body> (the toolbar's overflow-x
 * would clip it) and anchored to the trigger; every mousedown inside the
 * picker is preventDefault'ed, so focus and selection never leave the
 * editor — the block under the cursor is exactly what gets changed.
 */

/** Icon geometry from Editor.dc.html renderVals() `tools` (stroke 2, round). */
const ICON_PATHS: Record<string, string> = {
  bold: 'M7 5h6a3.5 3.5 0 0 1 0 7H7zM7 12h7a3.5 3.5 0 0 1 0 7H7z',
  italic: 'M15 5h-5M14 19H9M14 5l-4 14',
  strike: 'M5 12h14M16 7a4 3 0 0 0-8 0c0 4 8 2 8 6a4 3 0 0 1-8 0',
  bulletList: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01',
  orderedList: 'M10 6h10M10 12h10M10 18h10M4 4v4M3 18h3l-3 3h3',
  taskList: 'M4 5h5v5H4zM13 7h7M4 14h5v5H4zM13 16h7',
  table: 'M3 5h18v14H3zM3 10h18M9 5v14',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01',
  codeBlock: 'm9 8-5 4 5 4M15 8l5 4-5 4',
  // F3: link and diagram joined the bar (Editor.dc.html toolbar); the
  // geometry matches the bubble toolbar (link) and the slash menu (diagram).
  link: 'M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1',
  diagram: 'M4 4h6v6H4zM14 14h6v6h-6zM10 7h4v10',
};

interface ToolButton {
  key: string;
  /** i18n suffix in `editor:*` — also the aria-label. */
  label: string;
  active: () => boolean;
  run: () => void;
  /** Hidden unless the editor carries an upload context. */
  needsImage?: boolean;
}

/** The option set: exactly the block types the editor can set
 * today (paragraph and heading levels 1–4, same set as bubble/shortcuts). */
const BLOCK_OPTIONS = ['p', 'h1', 'h2', 'h3', 'h4'] as const;
type BlockOption = (typeof BLOCK_OPTIONS)[number];

const MENU_ID = 'editor-block-type-menu';

/** i18n keys per option — literal strings, the check-i18n scanner reads them. */
// i18n-keys: editor:paragraph editor:heading1 editor:heading2 editor:heading3 editor:heading4
const BLOCK_LABEL_KEYS: Record<BlockOption, string> = {
  p: 'editor:paragraph',
  h1: 'editor:heading1',
  h2: 'editor:heading2',
  h3: 'editor:heading3',
  h4: 'editor:heading4',
};

function currentBlock(editor: Editor): BlockOption {
  for (const level of [1, 2, 3, 4] as const) {
    if (editor.isActive('heading', { level })) {
      return `h${level}` as BlockOption;
    }
  }
  return 'p';
}

export function FormatToolbar({
  editor,
  onPickImage,
  afterTools,
}: {
  editor: Editor;
  onPickImage?: () => void;
  /** Card D10: extra controls appended after the tool buttons (voice
   * button); renders nothing when the feature is off — no placeholder,
   * no gap. */
  afterTools?: ReactNode;
}) {
  const { t } = useTranslation();
  // Active states follow every transaction while the editor is mounted.
  const [, bump] = useState(0);
  useEffect(() => {
    const onTransaction = () => bump((n) => n + 1);
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
    };
  }, [editor]);

  // F3 (Editor.dc.html): the buttons are grouped by separators — marks,
  // lists, inserted blocks — followed by dictation (afterTools).
  const toolGroups: ToolButton[][] = [
    [
      {
        key: 'bold',
        label: t('editor:bold'),
        active: () => editor.isActive('bold'),
        run: () => editor.chain().focus().toggleBold().run(),
      },
      {
        key: 'italic',
        label: t('editor:italic'),
        active: () => editor.isActive('italic'),
        run: () => editor.chain().focus().toggleItalic().run(),
      },
      {
        key: 'strike',
        label: t('editor:strike'),
        active: () => editor.isActive('strike'),
        run: () => editor.chain().focus().toggleStrike().run(),
      },
      {
        key: 'link',
        label: t('editor:link'),
        active: () => editor.isActive('link'),
        // Same prompt/unset behaviour as the selection bubble toolbar.
        run: () => {
          applyLinkPrompt(editor, t);
        },
      },
    ],
    [
      {
        key: 'bulletList',
        label: t('editor:bulletList'),
        active: () => editor.isActive('bulletList'),
        run: () => editor.chain().focus().toggleBulletList().run(),
      },
      {
        key: 'orderedList',
        label: t('editor:orderedList'),
        active: () => editor.isActive('orderedList'),
        run: () => editor.chain().focus().toggleOrderedList().run(),
      },
      {
        key: 'taskList',
        label: t('editor:taskList'),
        active: () => editor.isActive('taskList'),
        run: () => editor.chain().focus().toggleTaskList().run(),
      },
    ],
    [
      {
        key: 'table',
        label: t('editor:table'),
        active: () => editor.isActive('table'),
        // Same starting table the slash menu inserts (card 22).
        run: () =>
          editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
      },
      {
        key: 'image',
        label: t('editor:image'),
        active: () => false,
        run: () => onPickImage?.(),
        needsImage: true,
      },
      {
        key: 'codeBlock',
        label: t('editor:codeBlock'),
        active: () => editor.isActive('codeBlock'),
        run: () => editor.chain().focus().toggleCodeBlock().run(),
      },
      {
        key: 'diagram',
        label: t('editor:mermaid'),
        active: () => editor.isActive('mermaid'),
        // Same block as the slash menu's Diagramm entry (card 26).
        run: () => editor.chain().focus().insertContent({ type: 'mermaid' }).run(),
      },
    ],
  ];

  const setBlock = (option: BlockOption): void => {
    if (option === 'p') {
      editor.chain().focus().setParagraph().run();
      return;
    }
    const level = Number(option.slice(1)) as 1 | 2 | 3 | 4;
    editor.chain().focus().setHeading({ level }).run();
  };

  // --- block-type picker state ------------------------------------------------
  const current = currentBlock(editor);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const [highlight, setHighlight] = useState<BlockOption>('p');

  const openMenu = (): void => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect !== undefined) {
      setAnchor({ top: rect.bottom + 4, left: rect.left });
    }
    setHighlight(current);
    setOpen(true);
  };

  const applyOption = (option: BlockOption): void => {
    setOpen(false);
    setBlock(option);
  };

  // A click anywhere outside closes the menu; scrolling or resizing moves the
  // trigger away from the fixed-positioned menu, so those close it too —
  // the simplest behavior a lightweight, mouse-first UI needs.
  useEffect(() => {
    if (!open) {
      return;
    }
    const onMousedown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (
        target !== null &&
        (menuRef.current?.contains(target) ?? false) === false &&
        (triggerRef.current?.contains(target) ?? false) === false
      ) {
        setOpen(false);
      }
    };
    const close = (): void => setOpen(false);
    window.addEventListener('mousedown', onMousedown, true);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('mousedown', onMousedown, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  const onTriggerKeydown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'Escape') {
      setOpen(false);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        openMenu();
        return;
      }
      const at = BLOCK_OPTIONS.indexOf(highlight);
      const next = event.key === 'ArrowDown' ? at + 1 : at - 1;
      setHighlight(
        BLOCK_OPTIONS[Math.min(Math.max(next, 0), BLOCK_OPTIONS.length - 1)] ?? highlight,
      );
      return;
    }
    if (open && (event.key === 'Enter' || event.key === ' ')) {
      // The native button click would only toggle the menu closed — while it
      // is open, keys pick the highlighted entry instead.
      event.preventDefault();
      applyOption(highlight);
    }
  };

  const picker = open
    ? createPortal(
        <div
          ref={menuRef}
          id={MENU_ID}
          role="listbox"
          className="editor-topbar__menu"
          aria-label={t('editor:blockTypeLabel')}
          style={{ top: `${String(anchor.top)}px`, left: `${String(anchor.left)}px` }}
          onMouseDown={(event) => event.preventDefault() /* keep the selection */}
        >
          {BLOCK_OPTIONS.map((option) => (
            <div
              key={option}
              id={`editor-block-type-opt-${option}`}
              role="option"
              aria-selected={option === current}
              className={
                option === highlight ? 'editor-topbar__option is-active' : 'editor-topbar__option'
              }
              onClick={() => applyOption(option)}
            >
              {t(BLOCK_LABEL_KEYS[option])}
            </div>
          ))}
        </div>,
        document.body,
      )
    : null;

  return (
    <div className="editor-topbar" role="toolbar" aria-label={t('editor:toolbarLabel')}>
      <span className="editor-topbar__block">
        <button
          ref={triggerRef}
          type="button"
          role="combobox"
          className="editor-topbar__select"
          aria-label={t('editor:blockTypeLabel')}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? MENU_ID : undefined}
          aria-activedescendant={open ? `editor-block-type-opt-${highlight}` : undefined}
          onMouseDown={(event) => event.preventDefault() /* keep the selection */}
          onClick={() => (open ? setOpen(false) : openMenu())}
          onKeyDown={onTriggerKeydown}
        >
          {t(BLOCK_LABEL_KEYS[current])}
          <svg
            className="editor-topbar__chevron"
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            aria-hidden="true"
            focusable="false"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        {picker}
      </span>
      {toolGroups.map((group, groupIndex) => (
        <Fragment key={`group-${String(groupIndex)}`}>
          <span className="editor-topbar__separator" aria-hidden="true" />
          {group
            .filter((tool) => !tool.needsImage || onPickImage !== undefined)
            .map((tool) => (
              <button
                key={tool.key}
                type="button"
                className={
                  tool.active() ? 'editor-topbar__button is-active' : 'editor-topbar__button'
                }
                aria-label={tool.label}
                aria-pressed={tool.active()}
                onMouseDown={(event) => event.preventDefault() /* keep the selection */}
                onClick={tool.run}
              >
                <svg
                  width="17"
                  height="17"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path d={ICON_PATHS[tool.key]} />
                </svg>
              </button>
            ))}
        </Fragment>
      ))}
      {/* Dictation closes the bar (card D10); its group separator is a
        `::before` of this wrapper so nothing — not even the gap — remains
        when the voice feature is off and the button renders nothing. */}
      <span className="editor-topbar__voice">{afterTools}</span>
    </div>
  );
}
