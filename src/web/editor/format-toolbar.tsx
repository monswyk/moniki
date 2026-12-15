import { useEffect, useState } from 'react';
import type { Editor } from '@tiptap/core';
import { useTranslation } from 'react-i18next';

/**
 * The persistent formatting toolbar of Editor.dc.html (U7): 48 px bar on
 * `var(--side)` above the editor — block-type select, separator, and icon
 * buttons for the marks and blocks that exist today (cards 20/22/22b).
 * The image button only appears when the editor has an upload context
 * (`onPickImage`), mirroring the slash menu's Image entry.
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

/** The select's option set: exactly the block types the editor can set
 * today (paragraph and heading levels 1–4, same set as bubble/shortcuts). */
const BLOCK_OPTIONS = ['p', 'h1', 'h2', 'h3', 'h4'] as const;
type BlockOption = (typeof BLOCK_OPTIONS)[number];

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
}: {
  editor: Editor;
  onPickImage?: () => void;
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

  const tools: ToolButton[] = [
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
  ];

  const setBlock = (option: BlockOption): void => {
    if (option === 'p') {
      editor.chain().focus().setParagraph().run();
      return;
    }
    const level = Number(option.slice(1)) as 1 | 2 | 3 | 4;
    editor.chain().focus().setHeading({ level }).run();
  };

  return (
    <div className="editor-topbar" role="toolbar" aria-label={t('editor:toolbarLabel')}>
      <span className="editor-topbar__block">
        <select
          className="editor-topbar__select"
          aria-label={t('editor:blockTypeLabel')}
          value={currentBlock(editor)}
          onMouseDown={(event) => event.preventDefault() /* keep the selection */}
          onChange={(event) => setBlock(event.target.value as BlockOption)}
        >
          {BLOCK_OPTIONS.map((option) => (
            <option key={option} value={option}>
              {option === 'p' ? t('editor:paragraph') : t(`editor:heading${option.slice(1)}`)}
            </option>
          ))}
        </select>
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
      </span>
      <span className="editor-topbar__separator" aria-hidden="true" />
      {tools
        .filter((tool) => !tool.needsImage || onPickImage !== undefined)
        .map((tool) => (
          <button
            key={tool.key}
            type="button"
            className={tool.active() ? 'editor-topbar__button is-active' : 'editor-topbar__button'}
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
    </div>
  );
}
