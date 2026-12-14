// @vitest-environment jsdom
import { Editor, type JSONContent } from '@tiptap/core';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { coreExtensions } from '../../src/shared/editor/extensions';
import { PageContent } from '../../src/web/components/PageContent';

/**
 * The read-only page view (card 19): anchors, highlighting and the blockId
 * transaction wiring, exercised against the real ProseMirror view.
 */

const HEADING_ID = '01987abc-0000-7000-8000-000000000010';
const PARAGRAPH_ID = '01987abc-0000-7000-8000-000000000011';
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const sampleDoc: JSONContent = {
  type: 'doc',
  content: [
    {
      type: 'heading',
      attrs: { level: 2, blockId: HEADING_ID },
      content: [{ type: 'text', text: 'Anchored heading' }],
    },
    {
      type: 'paragraph',
      attrs: { blockId: PARAGRAPH_ID },
      content: [{ type: 'text', text: 'body' }],
    },
    {
      type: 'codeBlock',
      attrs: { language: 'javascript', blockId: '01987abc-0000-7000-8000-000000000012' },
      content: [{ type: 'text', text: 'const answer = 42;' }],
    },
    {
      type: 'taskList',
      content: [
        {
          type: 'taskItem',
          attrs: { checked: true },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'done' }] }],
        },
      ],
    },
  ],
};

afterEach(cleanup);

describe('PageContent (card 19)', () => {
  it('renders headings with the blockId as anchor id', () => {
    const { container } = render(<PageContent contentJson={JSON.stringify(sampleDoc)} />);
    const heading = container.querySelector('h2');
    expect(heading?.textContent).toBe('Anchored heading');
    expect(heading?.id).toBe(HEADING_ID);
    expect(heading?.getAttribute('data-block-id')).toBe(HEADING_ID);
    expect(container.querySelector('p')?.getAttribute('data-block-id')).toBe(PARAGRAPH_ID);
  });

  it('renders code with the language class and lowlight token classes', () => {
    const { container } = render(<PageContent contentJson={JSON.stringify(sampleDoc)} />);
    const code = container.querySelector('pre code');
    expect(code?.className).toContain('language-javascript');
    // The lowlight decoration plugin of the read-only view highlights tokens.
    expect(code?.querySelector('span.hljs-keyword')?.textContent).toBe('const');
  });

  it('renders the task list and stays non-editable', () => {
    const { container } = render(<PageContent contentJson={JSON.stringify(sampleDoc)} />);
    const item = container.querySelector('ul[data-type="taskList"] li');
    expect(item?.getAttribute('data-checked')).toBe('true');
    expect(container.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('false');
  });

  it('renders nothing for a document outside the schema (legacy rows)', () => {
    const { container } = render(<PageContent contentJson='{"type":"doc","content":[1]}' />);
    expect(container.innerHTML).toBe('');
  });
});

describe('blockId through the editor extension', () => {
  function openEditor(content: JSONContent): Editor {
    const element = document.createElement('div');
    document.body.append(element);
    return new Editor({ element, extensions: coreExtensions(), content });
  }

  function blockIdOf(editor: Editor, index: number): string {
    const attrs = editor.getJSON().content?.[index]?.attrs;
    return String(attrs?.['blockId'] ?? '');
  }

  function blockCount(editor: Editor): number {
    return editor.getJSON().content?.length ?? 0;
  }

  it('assigns ids on the first edit and keeps them on every later one', () => {
    const editor = openEditor({ type: 'doc', content: [{ type: 'paragraph' }] });
    editor.commands.insertContent('first');
    const first = blockIdOf(editor, 0);
    expect(first).toMatch(UUID_V7);

    editor.commands.insertContentAt(editor.state.doc.content.size, { type: 'paragraph' });
    expect(blockCount(editor)).toBe(2);
    expect(blockIdOf(editor, 0)).toBe(first);
    expect(blockIdOf(editor, 1)).toMatch(UUID_V7);
    expect(blockIdOf(editor, 1)).not.toBe(first);
    editor.destroy();
  });

  it('replaces the duplicated id when content is pasted within the page', () => {
    const editor = openEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { blockId: PARAGRAPH_ID },
          content: [{ type: 'text', text: 'x' }],
        },
      ],
    });
    // The paste path: the inserted slice still carries the source id.
    editor.commands.insertContentAt(editor.state.doc.content.size, {
      type: 'paragraph',
      attrs: { blockId: PARAGRAPH_ID },
      content: [{ type: 'text', text: 'copy' }],
    });
    expect(blockCount(editor)).toBe(2);
    expect(blockIdOf(editor, 0)).toBe(PARAGRAPH_ID);
    expect(blockIdOf(editor, 1)).toMatch(UUID_V7);
    expect(blockIdOf(editor, 1)).not.toBe(PARAGRAPH_ID);
    editor.destroy();
  });
});
