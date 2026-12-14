import { useEffect, useState } from 'react';
import type { Editor } from '@tiptap/core';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

/**
 * Bubble toolbar (docs/spec/04 "Editing UX", card 20): the content of the
 * TipTap BubbleMenu shown while a text selection is alive. One row of
 * toggles plus the block buttons; every control exists as a keyboard
 * shortcut too (Cmd/Ctrl+B/I/U/K from the mark extensions, Mod-k and
 * Cmd+Alt+0 from `pageEditorShortcuts`, Cmd+Alt+1..4 from Heading).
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
}

export function BubbleToolbar({ editor }: { editor: Editor }) {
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

  const marks: ToolbarButton[] = [
    {
      key: 'bold',
      label: t('editor:bold'),
      active: editor.isActive('bold'),
      run: () => editor.chain().focus().toggleBold().run(),
    },
    {
      key: 'italic',
      label: t('editor:italic'),
      active: editor.isActive('italic'),
      run: () => editor.chain().focus().toggleItalic().run(),
    },
    {
      key: 'underline',
      label: t('editor:underline'),
      active: editor.isActive('underline'),
      run: () => editor.chain().focus().toggleUnderline().run(),
    },
    {
      key: 'strike',
      label: t('editor:strike'),
      active: editor.isActive('strike'),
      run: () => editor.chain().focus().toggleStrike().run(),
    },
    {
      key: 'code',
      label: t('editor:code'),
      active: editor.isActive('code'),
      run: () => editor.chain().focus().toggleCode().run(),
    },
    {
      key: 'highlight',
      label: t('editor:highlight'),
      active: editor.isActive('highlight'),
      run: () => editor.chain().focus().toggleHighlight().run(),
    },
    {
      key: 'link',
      label: editor.isActive('link') ? t('editor:removeLink') : t('editor:link'),
      active: editor.isActive('link'),
      run: () => applyLinkPrompt(editor, t),
    },
  ];
  const blocks: ToolbarButton[] = [
    {
      key: 'paragraph',
      label: t('editor:paragraph'),
      active: editor.isActive('paragraph'),
      run: () => editor.chain().focus().setParagraph().run(),
    },
    ...([1, 2, 3, 4] as const).map((level) => ({
      key: `heading${level}`,
      label: t(`editor:heading${level}`),
      active: editor.isActive('heading', { level }),
      run: () => editor.chain().focus().toggleHeading({ level }).run(),
    })),
  ];

  return (
    <div className="bubble-toolbar" role="toolbar" aria-label={t('editor:toolbarLabel')}>
      {marks.map((button) => (
        <button
          key={button.key}
          type="button"
          className={button.active ? 'bubble-toolbar__button is-active' : 'bubble-toolbar__button'}
          aria-label={button.label}
          aria-pressed={button.active}
          onMouseDown={(event) => event.preventDefault() /* keep the selection */}
          onClick={button.run}
        >
          {button.label}
        </button>
      ))}
      <span className="bubble-toolbar__separator" aria-hidden="true" />
      {blocks.map((button) => (
        <button
          key={button.key}
          type="button"
          className={button.active ? 'bubble-toolbar__button is-active' : 'bubble-toolbar__button'}
          aria-label={button.label}
          aria-pressed={button.active}
          onMouseDown={(event) => event.preventDefault() /* keep the selection */}
          onClick={button.run}
        >
          {button.label}
        </button>
      ))}
    </div>
  );
}
