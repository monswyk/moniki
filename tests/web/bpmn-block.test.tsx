// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PageContent } from '../../src/web/components/PageContent';
import { PageEditor } from '../../src/web/editor/PageEditor';
import { renderWithProviders } from './helpers';

/**
 * Card D5 task 1 (web part): a page containing a `bpmn` block renders —
 * until the bpmn-js viewer arrives with card D7 the block shows its source
 * as plain code. Nothing crashes in the read view or the editor, and the
 * block does not drag the mermaid chunk along.
 */

const mm = vi.hoisted(() => ({ loaded: false }));
vi.mock('mermaid', () => {
  mm.loaded = true;
  return {
    default: {
      initialize: () => undefined,
      render: async () => ({ svg: '<svg></svg>', diagramType: 'flowchart' }),
    },
  };
});

const BLOCK_ID = '01987abc-0000-7000-8000-0000000000d5';
const XML =
  '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d">' +
  '<bpmn:process id="Process_1"><bpmn:task id="Task_1" name="Zürich &amp; Ost" /></bpmn:process>' +
  '</bpmn:definitions>';

const bpmnDoc = (): JSONContent => ({
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Before' }] },
    { type: 'bpmn', attrs: { xml: XML, blockId: BLOCK_ID } },
    { type: 'paragraph', content: [{ type: 'text', text: 'After' }] },
  ],
});

describe('bpmn block in the web surfaces (card D5)', () => {
  it('renders the source as code in the read view without loading mermaid', () => {
    const { container } = renderWithProviders(
      <PageContent contentJson={JSON.stringify(bpmnDoc())} />,
    );
    const code = container.querySelector('.editor-bpmn code');
    expect(code?.textContent).toBe(XML);
    expect(mm.loaded).toBe(false);
  });

  it('opens in the editor without crashing and keeps the source', async () => {
    const holder: { editor: Editor | null } = { editor: null };
    renderWithProviders(
      <PageEditor
        content={bpmnDoc()}
        onReady={(instance) => {
          holder.editor = instance;
        }}
      />,
    );
    await waitFor(() => expect(holder.editor).not.toBeNull());
    const editor = holder.editor as Editor;
    const nodes: JSONContent[] = [];
    editor.state.doc.forEach((node) => nodes.push(node.toJSON()));
    expect(nodes.map((node) => node.type)).toEqual(['paragraph', 'bpmn', 'paragraph']);
    expect(nodes[1]?.attrs).toMatchObject({ xml: XML, blockId: BLOCK_ID });
  });
});
