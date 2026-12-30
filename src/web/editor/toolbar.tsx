import { useEffect, useState } from 'react';
import type { Editor } from '@tiptap/core';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

/**
 * Bubble toolbar (docs/spec/04 "Editing UX", cards 20 + U7): the content of
 * the TipTap BubbleMenu shown while a text selection is alive — 30 px
 * glyph/icon buttons for the marks, styled per Editor.dc.html ("Auswahl
 * formatieren"). Every control exists as a keyboard shortcut too (Cmd/Ctrl+
 * B/I/U/K from the mark extensions, Mod-k and Cmd+Alt+0 from
 * `pageEditorShortcuts`, Cmd+Alt+1..4 from Heading).
 */

/** Link handling: an active link is removed; otherwise the URL is asked
 * for. An empty answer on an existing link removes it, on a fresh
 * selection nothing happens. The protocol gate itself lives in the schema
 * (StarterKit Link with `protocols: ['http','https']`). */
export function applyLinkPrompt(editor: Editor, t: TFunction): boolean {
  if (editor.isActive('link')) {
    editor.chain().focus().extendMarkRange('link').unsetLink().run();
    return true;
  }
  if (editor.state.selection.empty) {
    return false;
  }
  const answer = window.prompt(t('editor:linkPrompt'));
  if (answer === null) {
    return false;
  }
  const href = answer.trim();
  if (href === '') {
    return true;
  }
  editor.chain().focus().extendMarkRange('link').setLink({ href }).run();
  return true;
}

interface ToolbarButton {
  key: string;
  label: string;
  active: boolean;
  run: () => void;
  /** Screen glyph ("B", "I", "</>") or inline SVG key; every button shows
   * one of them — the aria-label carries the full name (Editor.dc.html). */
  glyph?: string;
  icon?: 'underline' | 'strike' | 'highlight' | 'link';
}

/** Bubble-menu icon geometry (Editor.dc.html): link from the screen itself,
 * underline/strike/highlight in the same stroke-2 round-cap style. */
const BUBBLE_ICON_PATHS: Record<string, string[]> = {
  underline: ['M6 4v6a6 6 0 0 0 12 0V4', 'M4 20h16'],
  strike: ['M5 12h14', 'M16 7a4 3 0 0 0-8 0c0 4 8 2 8 6a4 3 0 0 1-8 0'],
  highlight: ['m12 20h9', 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z'],
  link: [
    'M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1',
    'M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1',
  ],
};

export function BubbleToolbar({
  editor,
  /** Card V8: mark keys the context's format cannot express (the vault
   * editor hides highlight and underline — neither exists in Markdown). */
  hiddenKeys,
}: {
  editor: Editor;
  hiddenKeys?: readonly string[];
}) {
  const { t } = useTranslation();
  // The toolbar reflects active marks and the heading state, so it must
  // re-render on every transaction the BubbleMenu is open for.
  const [, bump] = useState(0);
  useEffect(() => {
    const onTouch = () => bump((n) => n + 1);
    editor.on('transaction', onTouch);
    return () => {
      editor.off('transaction', onTouch);
    };
  }, [editor]);

  // The bubble menu carries the marks of card 20 as 30 px glyphs/icons
  // (Editor.dc.html); block types moved to the top toolbar's select (U7),
  // while the Mod-Alt shortcuts keep working unchanged.
  const marks: ToolbarButton[] = [
    {
      key: 'bold',
      label: t('editor:bold'),
      active: editor.isActive('bold'),
      run: () => editor.chain().focus().toggleBold().run(),
      glyph: 'B',
    },
    {
      key: 'italic',
      label: t('editor:italic'),
      active: editor.isActive('italic'),
      run: () => editor.chain().focus().toggleItalic().run(),
      glyph: 'I',
    },
    {
      key: 'underline',
      label: t('editor:underline'),
      active: editor.isActive('underline'),
      run: () => editor.chain().focus().toggleUnderline().run(),
      icon: 'underline',
    },
    {
      key: 'strike',
      label: t('editor:strike'),
      active: editor.isActive('strike'),
      run: () => editor.chain().focus().toggleStrike().run(),
      icon: 'strike',
    },
    {
      key: 'code',
      label: t('editor:code'),
      active: editor.isActive('code'),
      run: () => editor.chain().focus().toggleCode().run(),
      glyph: '</>',
    },
    {
      key: 'highlight',
      label: t('editor:highlight'),
      active: editor.isActive('highlight'),
      run: () => editor.chain().focus().toggleHighlight().run(),
      icon: 'highlight',
    },
    {
      key: 'link',
      label: editor.isActive('link') ? t('editor:removeLink') : t('editor:link'),
      active: editor.isActive('link'),
      run: () => applyLinkPrompt(editor, t),
      icon: 'link',
    },
  ];

  return (
    <div className="bubble-toolbar" role="toolbar" aria-label={t('editor:selectionToolbarLabel')}>
      {marks
        .filter((button) => hiddenKeys === undefined || !hiddenKeys.includes(button.key))
        .map((button) => (
          <button
            key={button.key}
            type="button"
            className={
              button.active
                ? `bubble-toolbar__button bubble-toolbar__button--${button.key} is-active`
                : `bubble-toolbar__button bubble-toolbar__button--${button.key}`
            }
            aria-label={button.label}
            aria-pressed={button.active}
            onMouseDown={(event) => event.preventDefault() /* keep the selection */}
            onClick={button.run}
          >
            {button.glyph ?? (
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                focusable="false"
              >
                {(BUBBLE_ICON_PATHS[button.icon as string] ?? []).map((d) => (
                  <path key={d} d={d} />
                ))}
              </svg>
            )}
          </button>
        ))}
    </div>
  );
}
