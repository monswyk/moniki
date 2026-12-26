// @vitest-environment jsdom
import { Editor } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import type { TFunction } from 'i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateDoc } from '../../src/shared/editor/schema';
import { PageEditor, pageEditorExtensions } from '../../src/web/editor/PageEditor';
import { slashItems } from '../../src/web/editor/slash-menu';
import type { MediaUploadOptions } from '../../src/web/editor/media-upload';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

installCleanup();

// Same jsdom Range shims ProseMirror needs for coordsAtPos (see
// page-editor.test.tsx).
const zeroRect = {
  x: 0,
  y: 0,
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  width: 0,
  height: 0,
  toJSON: () => ({}),
} as unknown as DOMRect;
Range.prototype.getClientRects ??= () =>
  ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => zeroRect;

const t = ((key: string, options?: object) =>
  String(
    (i18next.t as unknown as (k: string, o?: object) => unknown)(key, options),
  )) as unknown as TFunction;

const editors: Editor[] = [];

afterEach(() => {
  while (editors.length > 0) {
    editors.pop()?.destroy();
  }
});

function makeEditor(content?: JSONContent, media?: MediaUploadOptions): Editor {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: pageEditorExtensions(t, [], media),
    content,
  });
  editors.push(editor);
  return editor;
}

function nodeNames(doc: JSONContent, acc: string[] = []): string[] {
  if (doc.type !== undefined) {
    acc.push(doc.type);
  }
  for (const child of doc.content ?? []) {
    nodeNames(child, acc);
  }
  return acc;
}

function findNode(doc: JSONContent, type: string): JSONContent | undefined {
  if (doc.type === type) {
    return doc;
  }
  for (const child of doc.content ?? []) {
    const found = findNode(child, type);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

const UPLOAD_URL = 'POST /api/pages/page-1/attachments';

function imageFile(name = 'screenshot.png'): File {
  return new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });
}

function pdfFile(name = 'spec.pdf'): File {
  return new File([new Uint8Array([37, 80, 68, 70])], name, { type: 'application/pdf' });
}

/** The stored attachment row `attachments.upload` answers with. */
const uploadedRow = {
  id: 'att-77',
  pageId: 'page-1',
  filename: 'screenshot.png',
  mime: 'image/png',
  size: 4,
};

function pasteFiles(editor: Editor, files: File[]): void {
  fireEvent.paste(editor.view.dom, {
    clipboardData: { files, getData: () => '' },
  });
}

function dropFiles(editor: Editor, files: File[]): void {
  // jsdom has no layout, so ProseMirror's posAtCoords finds no position and
  // aborts the drop before any handleDrop runs. Pin the drop coordinate to
  // the start of the first paragraph — where a real browser would resolve a
  // drop onto empty content.
  editor.view.posAtCoords = (() => ({
    pos: 1,
    inside: 1,
    outside: 0,
    top: 0,
    bottom: 0,
  })) as unknown as typeof editor.view.posAtCoords;
  fireEvent.drop(editor.view.dom, {
    dataTransfer: { files, getData: () => '' },
    clientX: 20,
    clientY: 10,
  });
}

const mediaOptions = (): MediaUploadOptions => ({
  pageId: 'page-1',
  onError: () => undefined,
});

describe('image and attachment schema (card 22b)', () => {
  it('interpolates the filename into the uploading and failed messages', () => {
    // The toast text is built with the same key, so assert both render the
    // file name through i18next's {{...}} interpolation, not raw tokens.
    expect(String(i18next.t('editor:uploading', { filename: 'pic.png' }))).toBe(
      'Uploading pic.png…',
    );
    expect(String(i18next.t('editor:uploadFailed', { filename: 'pic.png' }))).toBe(
      'Upload failed: pic.png',
    );
  });

  it('validates image and attachment nodes in both directions', () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        {
          type: 'image',
          attrs: {
            attachmentId: 'att-1',
            src: '/api/attachments/att-1/pic.png',
            alt: 'pic.png',
            width: 320,
            align: 'center',
            caption: 'The release flow',
          },
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'See ' },
            {
              type: 'attachment',
              attrs: {
                attachmentId: 'att-2',
                filename: 'spec.pdf',
                size: 20480,
                mime: 'application/pdf',
              },
            },
          ],
        },
      ],
    };
    expect(() => validateDoc(doc)).not.toThrow();
  });
});

describe('file paste and drop (card 22b)', () => {
  it('paste of an image file uploads and inserts an image with attachmentId', async () => {
    const fetchMock = mockFetch({ [UPLOAD_URL]: { status: 201, body: uploadedRow } });
    const editor = makeEditor(undefined, mediaOptions());

    pasteFiles(editor, [imageFile()]);
    // Placeholder is visible while the upload is in flight, and its label
    // interpolates the file name — i18next only expands {{filename}}.
    const placeholder = editor.view.dom.querySelector('[data-testid="upload-placeholder"]');
    expect(placeholder).not.toBeNull();
    expect(placeholder?.textContent).toContain('screenshot.png');

    await waitFor(() => {
      const doc = editor.getJSON();
      expect(nodeNames(doc)).toContain('image');
    });
    expect(editor.view.dom.querySelector('[data-testid="upload-placeholder"]')).toBeNull();

    const image = findNode(editor.getJSON(), 'image');
    expect(image?.attrs?.['attachmentId']).toBe('att-77');
    expect(image?.attrs?.['src']).toBe('/api/attachments/att-77/screenshot.png');
    // Multipart upload to the attachments route with the file itself.
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/pages/page-1/attachments');
    expect((init.body as FormData).get('file')).toBeInstanceOf(File);
  });

  it('a failed upload removes the placeholder and reports the error', async () => {
    const onError = vi.fn();
    mockFetch({
      [UPLOAD_URL]: { status: 413, body: { error: { code: 'too_large', message: 'nope' } } },
    });
    const editor = makeEditor(undefined, { pageId: 'page-1', onError });

    pasteFiles(editor, [imageFile('big.png')]);
    const placeholder = editor.view.dom.querySelector('[data-testid="upload-placeholder"]');
    expect(placeholder).not.toBeNull();
    expect(placeholder?.textContent).toContain('big.png');

    await waitFor(() => expect(onError).toHaveBeenCalledWith('big.png'));
    expect(editor.view.dom.querySelector('[data-testid="upload-placeholder"]')).toBeNull();
    expect(nodeNames(editor.getJSON())).not.toContain('image');
  });

  it('drop of a PDF inserts an attachment node', async () => {
    mockFetch({
      [UPLOAD_URL]: {
        status: 201,
        body: {
          id: 'att-9',
          pageId: 'page-1',
          filename: 'spec.pdf',
          mime: 'application/pdf',
          size: 4,
        },
      },
    });
    const editor = makeEditor(undefined, mediaOptions());

    dropFiles(editor, [pdfFile()]);

    await waitFor(() => {
      const doc = editor.getJSON();
      expect(nodeNames(doc)).toContain('attachment');
      const attachment = findNode(doc, 'attachment');
      expect(attachment?.attrs?.['attachmentId']).toBe('att-9');
      expect(attachment?.attrs?.['filename']).toBe('spec.pdf');
      expect(attachment?.attrs?.['mime']).toBe('application/pdf');
    });
  });

  it('several files at once upload in parallel', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      const id = `att-${calls}`;
      return new Response(
        JSON.stringify({ id, pageId: 'page-1', filename: 'f', mime: 'x', size: 1 }),
        {
          status: 201,
        },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const editor = makeEditor(undefined, mediaOptions());

    pasteFiles(editor, [imageFile('one.png'), pdfFile('two.pdf')]);
    expect(editor.view.dom.querySelectorAll('[data-testid="upload-placeholder"]')).toHaveLength(2);

    await waitFor(() => {
      const names = nodeNames(editor.getJSON());
      expect(names.filter((name) => name === 'image')).toHaveLength(1);
      expect(names.filter((name) => name === 'attachment')).toHaveLength(1);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('an external image URL in pasted HTML stays external (no upload)', () => {
    const fetchMock = mockFetch({});
    const editor = makeEditor(undefined, mediaOptions());

    fireEvent.paste(editor.view.dom, {
      clipboardData: {
        files: [],
        getData: (kind: string) =>
          kind === 'text/html'
            ? '<p>notes</p><img src="https://example.com/diagram.png" alt="diagram">'
            : '',
      },
    });

    const image = findNode(editor.getJSON(), 'image');
    expect(image?.attrs?.['src']).toBe('https://example.com/diagram.png');
    expect(image?.attrs?.['attachmentId']).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('image NodeView (card 22b)', () => {
  const imageDoc = (width: number | null = 200): JSONContent => ({
    type: 'doc',
    content: [
      {
        type: 'image',
        attrs: {
          attachmentId: 'att-1',
          src: '/api/attachments/att-1/pic.png',
          alt: 'pic.png',
          width,
          align: null,
          caption: null,
        },
      },
    ],
  });

  function mountImage(width: number | null = 200) {
    const holder: { editor: Editor | null } = { editor: null };
    renderWithProviders(
      <PageEditor
        content={imageDoc(width)}
        pageId="page-1"
        onReady={(instance) => {
          holder.editor = instance;
        }}
      />,
    );
    return holder;
  }

  it('corner drag updates the width attribute (aspect kept via CSS)', async () => {
    const holder = mountImage(200);
    await waitFor(() => expect(holder.editor).not.toBeNull());
    await screen.findByTestId('image-node-view');
    const instance = holder.editor as Editor;

    const handle = document.querySelector('.editor-image-view__handle--se');
    expect(handle).not.toBeNull();
    fireEvent.mouseDown(handle as Element, { clientX: 100, clientY: 100 });
    fireEvent.mouseMove(document, { clientX: 220, clientY: 140 });
    fireEvent.mouseUp(document);

    await waitFor(() => {
      expect(findNode(instance.getJSON(), 'image')?.attrs?.['width']).toBe(320);
    });
  });

  it('alignment toolbar and caption input update the node', async () => {
    const holder = mountImage(240);
    await waitFor(() => expect(holder.editor).not.toBeNull());
    const view = await screen.findByTestId('image-node-view');
    const instance = holder.editor as Editor;

    // Caption lives below the image even without a selection.
    const caption = view.querySelector('.editor-image-view__caption') as HTMLInputElement;
    fireEvent.change(caption, { target: { value: 'The release flow' } });
    await waitFor(() => {
      expect(findNode(instance.getJSON(), 'image')?.attrs?.['caption']).toBe('The release flow');
    });

    // The alignment toolbar appears once the node is selected.
    instance.commands.setNodeSelection(0);
    const center = await screen.findByRole('button', { name: t('editor:alignCenter') });
    fireEvent.click(center);
    await waitFor(() => {
      expect(findNode(instance.getJSON(), 'image')?.attrs?.['align']).toBe('center');
    });
  });

  it('slash menu offers Image and File next to the table', () => {
    const ids = slashItems(t, { pickImage: () => undefined, pickFile: () => undefined }).map(
      (item) => item.id,
    );
    expect(ids).toEqual([
      'heading1',
      'heading2',
      'heading3',
      'heading4',
      'bulletList',
      'orderedList',
      'taskList',
      'quote',
      'codeBlock',
      'divider',
      'table',
      'toc',
      'twoColumn',
      'panelInfo',
      'panelNote',
      'panelWarning',
      'panelSuccess',
      'mermaid',
      'bpmn',
      'details',
      'status',
      'image',
      'file',
    ]);
  });
});
