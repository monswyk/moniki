import { describe, expect, it } from 'vitest';
import { prosemirrorJSONToYDoc, yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
import type { JSONContent } from '@tiptap/core';
import { getEditorSchema, validateDoc } from '../../src/shared/editor/schema.js';

/**
 * Card 26 task 8 (shared part): the `toc` and `mermaid` nodes validate
 * against the shared schema and survive the production seed pipeline. The
 * walk uses the SAME conversion the collaboration server uses (`…(schema,
 * json, 'default')` in `src/server/collab/live.ts`), mirroring the card 25
 * file next to this one.
 */

const TOC_BLOCK_ID = '01987abc-0000-7000-8000-000000000030';
const MERMAID_BLOCK_ID = '01987abc-0000-7000-8000-000000000031';
const MERMAID_CODE = 'graph LR\n  A["Zürich"] --> B["Berlin"]';

const blocksBDoc = (): JSONContent => ({
  type: 'doc',
  content: [
    { type: 'toc', attrs: { blockId: TOC_BLOCK_ID } },
    { type: 'mermaid', attrs: { code: MERMAID_CODE, blockId: MERMAID_BLOCK_ID } },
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

describe('toc and mermaid through the Y.Doc seed pipeline (card 26)', () => {
  it('the shared schema accepts both nodes', () => {
    expect(() => validateDoc(blocksBDoc())).not.toThrow();
  });

  it('JSON -> Y.Doc -> JSON keeps the toc identity and the mermaid source', () => {
    const json = blocksBDoc();
    const seeded = prosemirrorJSONToYDoc(getEditorSchema(), json, 'default');
    let back: JSONContent;
    try {
      back = yXmlFragmentToProsemirrorJSON(seeded.getXmlFragment('default'));
    } finally {
      seeded.destroy();
    }

    expect(() => validateDoc(back)).not.toThrow();
    expect(collect(back, 'toc')[0]?.attrs).toMatchObject({ blockId: TOC_BLOCK_ID });
    // Multiline and non-ASCII source survive the fragment round trip.
    expect(collect(back, 'mermaid')[0]?.attrs).toMatchObject({
      code: MERMAID_CODE,
      blockId: MERMAID_BLOCK_ID,
    });
  });
});
