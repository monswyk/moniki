import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { prosemirrorJSONToYDoc, yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
import type { JSONContent } from '@tiptap/core';
import { getEditorSchema, validateDoc } from '../../src/shared/editor/schema.js';

/**
 * Card 25 task 5: the custom blocks sync through y-prosemirror. The test
 * walks the SAME conversion path the collaboration server uses for seeding
 * and reload (`prosemirrorJSONToYDoc(schema, json, 'default')` in
 * `src/server/collab/live.ts`), so it asserts against the production
 * pipeline rather than a private variant of it. All card 25 attrs are plain
 * strings/booleans — nothing non-serialisable ever reaches the Y.Doc.
 */

const KIND_BLOCK_ID = '01987abc-0000-7000-8000-000000000010';
const DETAILS_BLOCK_ID = '01987abc-0000-7000-8000-000000000011';

const customBlocksDoc = (): JSONContent => ({
  type: 'doc',
  content: [
    {
      type: 'panel',
      attrs: { kind: 'warning', blockId: KIND_BLOCK_ID },
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Careful: ' },
            { type: 'status', attrs: { text: 'Blocked', color: 'red' } },
          ],
        },
      ],
    },
    {
      type: 'details',
      attrs: { open: false, blockId: DETAILS_BLOCK_ID },
      content: [
        { type: 'detailsSummary', content: [{ type: 'text', text: 'More' }] },
        {
          type: 'detailsContent',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hidden' }] }],
        },
      ],
    },
  ],
});

/** All nodes of one type in document order. */
function collect(json: JSONContent, name: string): JSONContent[] {
  const found: JSONContent[] = [];
  const walk = (node: JSONContent): void => {
    if (node.type === name) {
      found.push(node);
    }
    for (const child of node.content ?? []) {
      walk(child);
    }
  };
  walk(json);
  return found;
}

describe('custom blocks through the Y.Doc seed pipeline (card 25)', () => {
  it('JSON -> Y.Doc -> JSON keeps panel kind, details open and status attrs', () => {
    const json = customBlocksDoc();
    // The input validates against the shared schema before seeding, just
    // like the server does with stored page content.
    expect(() => validateDoc(json)).not.toThrow();

    const seeded = prosemirrorJSONToYDoc(getEditorSchema(), json, 'default');
    let back: JSONContent;
    try {
      back = yXmlFragmentToProsemirrorJSON(seeded.getXmlFragment('default'));
    } finally {
      seeded.destroy();
    }

    expect(() => validateDoc(back)).not.toThrow();
    const [panel] = collect(back, 'panel');
    expect(panel?.attrs).toMatchObject({ kind: 'warning', blockId: KIND_BLOCK_ID });
    const [details] = collect(back, 'details');
    // The stored `false` survives — "open" only means absent-or-true.
    expect(details?.attrs).toMatchObject({ open: false, blockId: DETAILS_BLOCK_ID });
    const [status] = collect(back, 'status');
    expect(status?.attrs).toMatchObject({ text: 'Blocked', color: 'red' });
    // Structure survived: the summary/body split is still there.
    expect(collect(back, 'detailsSummary')[0]?.content?.[0]).toMatchObject({
      type: 'text',
      text: 'More',
    });
    expect(collect(back, 'detailsContent')).toHaveLength(1);
  });

  it('a shared update between two editors keeps the attrs equal', () => {
    const json = customBlocksDoc();
    const author = prosemirrorJSONToYDoc(getEditorSchema(), json, 'default');
    const peer = new Y.Doc();
    try {
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(author));
      const back = yXmlFragmentToProsemirrorJSON(peer.getXmlFragment('default'));
      const [panel] = collect(back, 'panel');
      expect(panel?.attrs).toMatchObject({ kind: 'warning', blockId: KIND_BLOCK_ID });
      const [details] = collect(back, 'details');
      expect(details?.attrs).toMatchObject({ open: false });
      const [status] = collect(back, 'status');
      expect(status?.attrs).toMatchObject({ text: 'Blocked', color: 'red' });
    } finally {
      author.destroy();
      peer.destroy();
    }
  });
});
