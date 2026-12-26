// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PageContent } from '../../src/web/components/PageContent';
import { PageEditor } from '../../src/web/editor/PageEditor';
import { installCleanup, renderWithProviders } from './helpers';

/**
 * Card D7 — the BPMN node view in the web surfaces: read view drives the
 * (mocked) bpmn-js viewer and fits it, render failures degrade to the i18n
 * message, the edit view validates its local draft through the new
 * `diagrams.validate` service: debounced 500 ms after the last keystroke,
 * stale answers dropped, invalid drafts never written, the valid source
 * written into the document WITHOUT replacing the text under the cursor,
 * and blur adopting the normalised source the document holds.
 */

interface FakeViewerInstance {
  container: HTMLElement;
  options: { rendererConfig?: Record<string, string> };
  xml: string | null;
  zooms: unknown[];
  destroyed: boolean;
  failNext: boolean;
}

const bpmn = vi.hoisted(() => ({ instances: [] as unknown[] }));

vi.mock('bpmn-js/lib/NavigatedViewer', () => {
  class FakeViewer {
    container: HTMLElement;
    options: { rendererConfig?: Record<string, string> };
    xml: string | null = null;
    zooms: unknown[] = [];
    destroyed = false;
    failNext = false;
    constructor(options: { container: HTMLElement; rendererConfig?: Record<string, string> }) {
      this.container = options.container;
      this.options = options;
      bpmn.instances.push(this);
    }
    async importXML(xml: string): Promise<{ warnings: unknown[] }> {
      if (this.failNext || xml.includes('BROKEN')) {
        throw new Error('failed to parse');
      }
      this.xml = xml;
      return { warnings: [] };
    }
    get(_name: string): { zoom: (...args: unknown[]) => number } {
      const self = this;
      return {
        zoom(...args: unknown[]): number {
          self.zooms.push(args[0]);
          return 1;
        },
      };
    }
    destroy(): void {
      this.destroyed = true;
    }
  }
  return { default: FakeViewer };
});

const apiMock = vi.fn();
vi.mock('../../src/web/api/client', () => ({
  api: (path: string, init: unknown) => apiMock(path, init),
}));

installCleanup();

const BLOCK_ID = '01987abc-0000-7000-8000-0000000000d7';
const XML =
  '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d">' +
  '<bpmn:process id="Process_1"><bpmn:task id="Task_1" name="Ship" /></bpmn:process>' +
  '</bpmn:definitions>';

const doc = (xml: string): JSONContent => ({
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Before' }] },
    { type: 'bpmn', attrs: { xml, blockId: BLOCK_ID } },
    { type: 'paragraph', content: [{ type: 'text', text: 'After' }] },
  ],
});

async function renderEditor(content: JSONContent): Promise<Editor> {
  const holder: { editor: Editor | null } = { editor: null };
  renderWithProviders(
    <PageEditor
      content={content}
      onReady={(instance) => {
        holder.editor = instance;
      }}
    />,
  );
  await waitFor(() => expect(holder.editor).not.toBeNull());
  return holder.editor as Editor;
}

const bpmnAttr = (editor: Editor): unknown => {
  let xml: unknown = null;
  editor.state.doc.forEach((node) => {
    if (node.type.name === 'bpmn') {
      xml = node.attrs['xml'];
    }
  });
  return xml;
};

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const latestViewer = (): FakeViewerInstance =>
  bpmn.instances[bpmn.instances.length - 1] as FakeViewerInstance;

beforeEach(() => {
  apiMock.mockReset();
  bpmn.instances.length = 0;
  // Theme tokens as the real app provides them on the root element; the
  // renderer must take its colors from these, not from literals.
  const root = document.documentElement.style;
  root.setProperty('--panel', '#ffffff');
  root.setProperty('--text', '#20242e');
});

describe('bpmn node view read mode (card D7)', () => {
  it('imports the source into the viewer and fits it to the box', async () => {
    const { container } = renderWithProviders(
      <PageContent contentJson={JSON.stringify(doc(XML))} />,
    );
    // The NodeView mounts asynchronously — the box appears with the viewer.
    await waitFor(() => expect(container.querySelector('.editor-bpmn__canvas')).not.toBeNull());
    await waitFor(() => expect(bpmn.instances).toHaveLength(1));
    await waitFor(() => expect(latestViewer().xml).toBe(XML));
    expect(latestViewer().zooms).toContain('fit-viewport');
    // The renderer is tinted from the theme tokens (fallbacks outside CSS).
    expect(latestViewer().options.rendererConfig).toMatchObject({
      defaultFillColor: '#ffffff',
      defaultStrokeColor: '#20242e',
      defaultLabelColor: '#20242e',
    });
  });

  it('shows the i18n message when rendering fails and keeps the page intact', async () => {
    const { container } = renderWithProviders(
      <PageContent contentJson={JSON.stringify(doc('BROKEN'))} />,
    );
    await waitFor(() =>
      expect(container.querySelector('.editor-bpmn__error')?.textContent).toBe(
        'The diagram could not be rendered.',
      ),
    );
    // The rest of the page renders as before — a broken diagram never kills it.
    expect(container.textContent).toContain('Before');
    expect(container.textContent).toContain('After');
  });

  it('destroys the viewer on unmount', async () => {
    const { unmount } = renderWithProviders(<PageContent contentJson={JSON.stringify(doc(XML))} />);
    await waitFor(() => expect(bpmn.instances).toHaveLength(1));
    unmount();
    expect(latestViewer().destroyed).toBe(true);
  });
});

describe('bpmn node view edit mode (card D7)', () => {
  it('validates the draft debounced 500 ms after the last keystroke', async () => {
    apiMock.mockResolvedValue({ valid: true, errors: [], source: XML });
    const editor = await renderEditor(doc(''));
    const textarea = document.querySelector('.editor-bpmn__source') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '<a' } });
    await wait(100);
    fireEvent.change(textarea, { target: { value: XML } });
    await wait(100);
    // Not yet: the timer restarted with the second keystroke.
    expect(apiMock).not.toHaveBeenCalled();
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(1));
    expect(apiMock).toHaveBeenCalledWith('/api/diagrams/validate', {
      method: 'POST',
      body: { type: 'bpmn', source: XML },
    });
    expect(bpmnAttr(editor)).toBe(XML);
  });

  it('writes a valid source into the document without touching the draft', async () => {
    apiMock.mockResolvedValue({ valid: true, errors: [], source: 'NORMALISED' });
    const editor = await renderEditor(doc(XML));
    const textarea = document.querySelector('.editor-bpmn__source') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'draft while typing' } });
    await waitFor(() => expect(bpmnAttr(editor)).toBe('NORMALISED'));
    // The text under the cursor stays untouched while typing continues.
    expect(textarea.value).toBe('draft while typing');
    await waitFor(() => expect(latestViewer().xml).toBe('NORMALISED'));
  });

  it('drops stale answers of superseded drafts', async () => {
    const deferred: { resolve: (value: unknown) => void }[] = [];
    apiMock.mockImplementation(() => new Promise((resolve) => deferred.push({ resolve })));
    const editor = await renderEditor(doc(XML));
    const textarea = document.querySelector('.editor-bpmn__source') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'draft one' } });
    await wait(600);
    expect(apiMock).toHaveBeenCalledTimes(1);
    fireEvent.change(textarea, { target: { value: 'draft two' } });
    await wait(600);
    expect(apiMock).toHaveBeenCalledTimes(2);
    // The newer answer wins even when it arrives first...
    deferred[1]!.resolve({ valid: true, errors: [], source: 'SOURCE_TWO' });
    await waitFor(() => expect(bpmnAttr(editor)).toBe('SOURCE_TWO'));
    // ...and the outdated answer is ignored when it arrives later.
    deferred[0]!.resolve({ valid: true, errors: [], source: 'SOURCE_ONE' });
    await wait(100);
    expect(bpmnAttr(editor)).toBe('SOURCE_TWO');
  });

  it('keeps the last valid document state on an invalid draft', async () => {
    apiMock.mockResolvedValue({ valid: false, errors: [{ message: 'boom', line: 3 }] });
    const editor = await renderEditor(doc(XML));
    const textarea = document.querySelector('.editor-bpmn__source') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'nonsense' } });
    await waitFor(() =>
      expect(document.querySelector('.editor-bpmn__error')?.textContent).toBe('Line 3: boom'),
    );
    expect(bpmnAttr(editor)).toBe(XML);
  });

  it('blur adopts the normalised source the document holds', async () => {
    apiMock.mockResolvedValue({ valid: true, errors: [], source: 'NORMALISED' });
    await renderEditor(doc(XML));
    const textarea = document.querySelector('.editor-bpmn__source') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'draft' } });
    await waitFor(() => expect(latestViewer().xml).toBe('NORMALISED'));
    fireEvent.blur(textarea);
    expect(textarea.value).toBe('NORMALISED');
  });

  it('follows a remote document change while the draft is clean', async () => {
    const editor = await renderEditor(doc(XML));
    await waitFor(() => expect(latestViewer().xml).toBe(XML));
    const textarea = document.querySelector('.editor-bpmn__source') as HTMLTextAreaElement;
    let pos = 0;
    editor.state.doc.forEach((node, offset) => {
      if (node.type.name === 'bpmn') {
        pos = offset;
      }
    });
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(pos, undefined, { xml: 'REMOTE_XML', blockId: BLOCK_ID }),
    );
    await waitFor(() => expect(latestViewer().xml).toBe('REMOTE_XML'));
    expect(textarea.value).toBe('REMOTE_XML');
  });

  it('zooms only with Ctrl/Cmd + wheel', async () => {
    await renderEditor(doc(XML));
    await waitFor(() => expect(latestViewer().xml).toBe(XML));
    const viewer = latestViewer();
    const box = document.querySelector('.editor-bpmn__preview')!.firstElementChild as HTMLElement;
    fireEvent.wheel(box, { deltaY: -120 });
    expect(viewer.zooms.filter((z) => typeof z === 'number')).toHaveLength(0);
    fireEvent.wheel(box, { deltaY: -120, ctrlKey: true });
    expect(viewer.zooms.some((z) => typeof z === 'number')).toBe(true);
  });
});
