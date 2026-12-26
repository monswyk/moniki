import { describe, expect, it } from 'vitest';
import { prosemirrorJSONToYDoc, yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
import type { JSONContent } from '@tiptap/core';
import { getEditorSchema, validateDoc } from '../../src/shared/editor/schema.js';
import { ensureBlockIdsJson } from '../../src/shared/editor/blockId.js';
import { MOVABLE_BLOCK_TYPES } from '../../src/shared/editor/block-slots.js';

/**
 * Card D5 task 1 (shared part): the `bpmn` node is registered everywhere the
 * `mermaid` node is — top level, columns, panels and `details` content — it
 * keeps `blockId` and the XML source through the production seed pipeline,
 * moves like the other atom blocks and an empty source (a freshly inserted
 * block) validates. The web view stays the plain fallback render until the
 * bpmn-js viewer arrives with card D7.
 */

const BLOCK_ID = '01987abc-0000-7000-8000-0000000000d5';
const XML =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="http://bpmn.io/schema/bpmn">\n' +
  '  <bpmn:process id="Process_1"><bpmn:task id="Task_1" name="Zürich & Ost" /></bpmn:process>\n' +
  '</bpmn:definitions>';

const bpmn = (attrs: Record<string, unknown> = { xml: XML, blockId: BLOCK_ID }): JSONContent => ({
  type: 'bpmn',
  attrs,
});
const doc = (...content: JSONContent[]): JSONContent => ({ type: 'doc', content });
const para = (text: string): JSONContent => ({
  type: 'paragraph',
  content: [{ type: 'text', text }],
});

describe('bpmn node registration (card D5)', () => {
  it('validates at top level and inside columns, panels and details content', () => {
    expect(() => validateDoc(doc(bpmn()))).not.toThrow();
    expect(() =>
      validateDoc(
        doc({
          type: 'columns',
          attrs: { blockId: '0194c2c0-0000-7000-8000-0000000000be' },
          content: [
            { type: 'column', content: [bpmn()] },
            { type: 'column', content: [para('r')] },
          ],
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateDoc(doc({ type: 'panel', attrs: { tone: 'info' }, content: [bpmn()] })),
    ).not.toThrow();
    expect(() =>
      validateDoc(
        doc({
          type: 'details',
          content: [
            { type: 'detailsSummary', content: [{ type: 'text', text: 'more' }] },
            { type: 'detailsContent', content: [bpmn()] },
          ],
        }),
      ),
    ).not.toThrow();
  });

  it('accepts the empty source of a freshly inserted block', () => {
    expect(() => validateDoc(doc(bpmn({ xml: '' })))).not.toThrow();
    expect(() => validateDoc(doc({ type: 'bpmn' }))).not.toThrow();
  });

  it('keeps blockId and the multiline XML source through the Y.Doc seed pipeline', () => {
    const json = doc(bpmn());
    const seeded = prosemirrorJSONToYDoc(getEditorSchema(), json, 'default');
    let back: JSONContent;
    try {
      back = yXmlFragmentToProsemirrorJSON(seeded.getXmlFragment('default'));
    } finally {
      seeded.destroy();
    }
    expect(() => validateDoc(back)).not.toThrow();
    expect(back.content?.[0]?.attrs).toMatchObject({ xml: XML, blockId: BLOCK_ID });
  });

  it('is a movable block type', () => {
    expect(MOVABLE_BLOCK_TYPES.has('bpmn')).toBe(true);
  });

  it('receives a blockId from ensureBlockIdsJson and keeps the source', () => {
    const stamped = ensureBlockIdsJson(doc(bpmn({ xml: XML }))) as JSONContent;
    const attrs = stamped.content?.[0]?.attrs as Record<string, unknown>;
    expect(typeof attrs['blockId']).toBe('string');
    expect(attrs['xml']).toBe(XML);
  });
});
