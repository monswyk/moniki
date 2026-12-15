// @vitest-environment jsdom
/**
 * Card 27 — the fixture pastes: each hand-written sample source document
 * (tests/fixtures/paste) is cleaned with `cleanPasteHtml` and loaded into a
 * headless editor through the shared schema parse; the resulting ProseMirror
 * JSON (minus the fresh blockIds BlockId assigns) must equal the expected
 * JSON shipped next to the fixture. Plus: the PageEditor seam (the extension
 * actually registers `transformPastedHTML`) and the data:-image upload flow
 * riding the card 22b attachment channel.
 */
import { Editor } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { fireEvent, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import type { TFunction } from 'i18next';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { coreExtensions } from '../../src/shared/editor/extensions';
import { cleanPasteHtml } from '../../src/shared/editor/paste/cleanHtml';
import { pageEditorExtensions } from '../../src/web/editor/PageEditor';
import type { MediaUploadOptions } from '../../src/web/editor/media-upload';
import { installCleanup, mockFetch } from './helpers';

installCleanup();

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

function headless(): Editor {
  const editor = new Editor({ extensions: coreExtensions(), content: '<p></p>' });
  editors.push(editor);
  return editor;
}

/** The comparison from the card: expected JSON WITHOUT blockIds — the
 * BlockId extension gives every pasted top-level block a fresh UUIDv7, so
 * ids are stripped before comparing (empty attrs objects drop out too). */
function stripBlockIds(node: JSONContent): JSONContent {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'blockId') {
      continue;
    }
    if (key === 'attrs' && typeof value === 'object' && value !== null) {
      const attrs = stripBlockIds(value as JSONContent);
      const cleanedAttrs = attrs as unknown as Record<string, unknown>;
      if (Object.keys(cleanedAttrs).length > 0) {
        copy['attrs'] = cleanedAttrs;
      }
      continue;
    }
    if (key === 'content' && Array.isArray(value)) {
      copy['content'] = (value as JSONContent[]).map((child) => stripBlockIds(child));
      continue;
    }
    copy[key] = value;
  }
  return copy as unknown as JSONContent;
}

function fixtureText(name: string, extension: string): string {
  return readFileSync(
    join(process.cwd(), 'tests', 'fixtures', 'paste', `${name}.${extension}`),
    'utf8',
  );
}

describe('paste fixtures map onto the schema', () => {
  for (const name of ['word-formatted', 'confluence-macros', 'google-docs', 'browser-plain']) {
    it(`${name}.html reaches the schema shape from ${name}.json`, () => {
      const cleaned = cleanPasteHtml(fixtureText(name, 'html'));
      const editor = headless();
      editor.commands.setContent(cleaned);
      const expected = JSON.parse(fixtureText(name, 'json')) as JSONContent;
      expect(stripBlockIds(editor.getJSON())).toEqual(expected);
    });
  }
});

describe('the PageEditor registers the cleanup as transformPastedHTML', () => {
  function makeEditor(media?: MediaUploadOptions): Editor {
    const element = document.createElement('div');
    document.body.appendChild(element);
    const editor = new Editor({
      element,
      extensions: pageEditorExtensions(t, [], media),
      content: '<p></p>',
    });
    editors.push(editor);
    return editor;
  }

  /** Run the registered prop exactly the way ProseMirror does on paste. */
  function runTransform(editor: Editor, html: string): string {
    const transformed = editor.view.someProp('transformPastedHTML', (fn) => fn(html, editor.view));
    if (typeof transformed !== 'string') {
      throw new Error('no transformPastedHTML prop registered on the PageEditor view');
    }
    return transformed;
  }

  it('cleans the HTML a real paste would hand to ProseMirror', () => {
    const editor = makeEditor();
    const cleaned = runTransform(
      editor,
      '<div style="color:red" class="MsoNormal"><script>steal()</script><h5>H</h5><p style="font-weight:bold">b</p></div>',
    );
    expect(cleaned).toBe('<h4>H</h4><p><strong>b</strong></p>');
  });

  /** Deliver a clipboard paste the way the card 22b tests do: a paste
   * event with a clipboardData shim (jsdom has no real ClipboardEvent
   * clipboardData support) carrying the given HTML. */
  function dispatchPaste(editor: Editor, html: string): void {
    fireEvent.paste(editor.view.dom, {
      clipboardData: {
        files: [] as File[],
        getData: (type: string) => (type === 'text/html' ? html : ''),
      },
    });
  }

  const UPLOAD_URL = 'POST /api/pages/page-1/attachments';
  const uploadedRow = {
    id: 'att-77',
    pageId: 'page-1',
    filename: 'pasted-image-1.png',
    mime: 'image/png',
    size: 3,
  };
  const dataImageHtml =
    '<p>chart follows</p><p><img src="data:image/png;base64,AAAA" alt="pasted"></p>';

  function findImage(doc: JSONContent): JSONContent | undefined {
    if (doc.type === 'image') {
      return doc;
    }
    for (const child of doc.content ?? []) {
      const found = findImage(child);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }

  it('uploads data: images of a paste like clipboard images and inserts the node', async () => {
    const fetchMock = mockFetch({ [UPLOAD_URL]: { body: uploadedRow } });
    const onError = vi.fn();
    const editor = makeEditor({ pageId: 'page-1', onError });
    dispatchPaste(editor, dataImageHtml);
    // The text half of the paste lands immediately; the image is still
    // uploading (card 22b placeholder, nothing invalid in the document).
    expect(editor.getText()).toContain('chart follows');
    expect(findImage(editor.getJSON())).toBeUndefined();
    await waitFor(() => {
      const attrs = findImage(editor.getJSON())?.attrs as Record<string, unknown> | undefined;
      expect(attrs?.['src']).toBe('/api/attachments/att-77/pasted-image-1.png');
    });
    const attrs = findImage(editor.getJSON())?.attrs as Record<string, unknown>;
    expect(attrs['attachmentId']).toBe('att-77');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    // The image sits after the pasted text, not before it.
    const types = [...Array(editor.state.doc.childCount).keys()].map(
      (index) => editor.state.doc.child(index).type.name,
    );
    expect(types.indexOf('image')).toBeGreaterThan(0);
  });

  it('drops the data: image and reports the error when the upload fails', async () => {
    mockFetch({ [UPLOAD_URL]: { body: {}, status: 500 } });
    const onError = vi.fn();
    const editor = makeEditor({ pageId: 'page-1', onError });
    dispatchPaste(editor, dataImageHtml);
    await waitFor(() => {
      expect(onError).toHaveBeenCalledWith('pasted-image-1.png');
    });
    expect(findImage(editor.getJSON())).toBeUndefined();
    expect(editor.getText()).toContain('chart follows');
  });

  it('leaves pastes without data: images to the default pipeline', () => {
    const onError = vi.fn();
    const fetchMock = mockFetch({});
    const editor = makeEditor({ pageId: 'page-1', onError });
    dispatchPaste(editor, '<p>plain text</p><p><img src="https://example.com/a.png"></p>');
    expect(editor.getText()).toContain('plain text');
    const image = findImage(editor.getJSON());
    expect((image?.attrs as Record<string, unknown>)?.['src']).toBe('https://example.com/a.png');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
