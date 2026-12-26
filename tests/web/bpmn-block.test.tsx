// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PageContent } from '../../src/web/components/PageContent';
import { PageEditor } from '../../src/web/editor/PageEditor';
import { installCleanup, renderWithProviders } from './helpers';

// The node view keeps async work (viewer creation, import) alive across
// ticks; unmounting every tree in afterEach lets them settle before the
// jsdom environment tears down.
installCleanup();

/**
 * Card D5 task 1 (web part), read view since card D7: a page containing a
 * `bpmn` block renders the diagram through the lazily loaded bpmn-js
 * viewer. Nothing crashes in the read view or the editor, and the block
 * does not drag the mermaid chunk along.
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

// The viewer mock keeps jsdom out of bpmn-js internals: D5's question is
// WHICH chunk loads (never mermaid), not how bpmn-js renders.
const bpmn = vi.hoisted(() => ({ imported: [] as string[] }));
vi.mock('bpmn-js/lib/NavigatedViewer', () => {
  class FakeViewer {
    async importXML(xml: string): Promise<{ warnings: unknown[] }> {
      bpmn.imported.push(xml);
      return { warnings: [] };
    }
    get(): { zoom: () => number } {
      return { zoom: () => 1 };
    }
    destroy(): void {}
  }
  return { default: FakeViewer };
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
  it('renders the diagram in the read view without loading mermaid', async () => {
    const { container } = renderWithProviders(
      <PageContent contentJson={JSON.stringify(bpmnDoc())} />,
    );
    // The NodeView mounts asynchronously — the box appears with the viewer.
    await waitFor(() => expect(container.querySelector('.editor-bpmn__canvas')).not.toBeNull());
    await waitFor(() => expect(bpmn.imported).toEqual([XML]));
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
