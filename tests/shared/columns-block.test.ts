// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { getEditorSchema, validateDoc } from '../../src/shared/editor/schema.js';
import { ensureBlockIds, BLOCK_ID_TYPES } from '../../src/shared/editor/blockId.js';
import { validSlotsFor, objectRangeAtPos } from '../../src/shared/editor/block-slots.js';
import { COLUMN_CONTENT, emptyColumnsContent } from '../../src/shared/editor/columns.js';
import {
  docToMarkdown,
  markdownToDoc,
  COLUMN_MARKER,
  COLUMNS_CLOSE_MARKER,
} from '../../src/shared/markdown/index.js';
import type { Node } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import type { JSONContent } from '@tiptap/core';

const expectValid = (json: JSONContent): void => {
  expect(() => validateDoc(json)).not.toThrow();
};

/** The constructor skips content expressions; `check()` enforces them — the
 * same pair of steps `validateDoc` performs (schema.ts). */
const expectInvalid = (json: JSONContent): void => {
  const schema = getEditorSchema();
  expect(() => {
    const built = schema.nodeFromJSON(json);
    built.check();
  }).toThrow();
};

/** Run the ensureBlockIds repair over a document. */
const repaired = (json: JSONContent): Node => {
  const schema = getEditorSchema();
  const state = EditorState.create({ schema, doc: schema.nodeFromJSON(json) });
  const tr = state.tr;
  ensureBlockIds(tr);
  return tr.doc;
};

/** Find a node of the given type; returns its node and position. */
function findNode(doc: Node, typeName: string): { node: Node; pos: number } | null {
  let found: { node: Node; pos: number } | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) {
      return false;
    }
    if (node.type.name === typeName) {
      found = { node, pos };
      return false;
    }
    return true;
  });
  return found;
}

/** The card U3 document: paragraphs outside and inside the columns block,
 * with a table, panel and nested list in the columns. */
function columnsDoc(): JSONContent {
  return {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Vor dem Block' }] },
      {
        type: 'columns',
        content: [
          {
            type: 'column',
            content: [
              { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Links' }] },
              { type: 'paragraph', content: [{ type: 'text', text: 'Linker Text' }] },
              {
                type: 'bulletList',
                content: [
                  {
                    type: 'listItem',
                    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Punkt A' }] }],
                  },
                ],
              },
            ],
          },
          {
            type: 'column',
            content: [
              {
                type: 'panel',
                attrs: { kind: 'warning' },
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Achtung' }] }],
              },
              {
                type: 'table',
                content: [
                  {
                    type: 'tableRow',
                    content: [
                      {
                        type: 'tableHeader',
                        content: [
                          { type: 'paragraph', content: [{ type: 'text', text: 'Spalte' }] },
                        ],
                      },
                    ],
                  },
                  {
                    type: 'tableRow',
                    content: [
                      {
                        type: 'tableCell',
                        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Wert' }] }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'Nach dem Block' }] },
    ],
  };
}

/** Normalise for round-trip comparison: PM's toJSON prints every default
 * attribute (blockId: null, colwidth: null, colspan: 1, …) while the import
 * writes only explicit ones. Ids and table geometry are editor territory
 * (spec 08: "ids are plain text", widths are a documented loss). */
const DROPPED_ATTRS = new Set(['blockId', 'colspan', 'rowspan']);
function withoutIds(node: JSONContent): JSONContent {
  const { attrs: _attrs, ...rest } = node;
  void _attrs;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node.attrs ?? {})) {
    if (DROPPED_ATTRS.has(key) || value === null || value === undefined) {
      continue;
    }
    kept[key] = value;
  }
  return {
    ...rest,
    ...(Object.keys(kept).length === 0 ? {} : { attrs: kept }),
    ...(node.content === undefined
      ? {}
      : { content: node.content.map((child) => withoutIds(child)) }),
  };
}

describe('columns schema (card U3)', () => {
  it('registers the columns and column nodes on the shared schema', () => {
    const schema = getEditorSchema();
    expect(schema.nodes['columns']).toBeDefined();
    expect(schema.nodes['column']).toBeDefined();
  });

  it('accepts exactly two columns holding mixed blocks (spec 04 validation)', () => {
    const schema = getEditorSchema();
    const doc = schema.nodeFromJSON(columnsDoc());
    doc.check();
    expectValid(columnsDoc());
    const columns = findNode(doc, 'columns');
    expect(columns).not.toBeNull();
    expect((columns as { node: Node }).node.childCount).toBe(2);
  });

  it('rejects one or three columns (content expression "column column")', () => {
    const one = {
      type: 'doc',
      content: [
        { type: 'columns', content: [{ type: 'column', content: [{ type: 'paragraph' }] }] },
      ],
    };
    const three = {
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            { type: 'column', content: [{ type: 'paragraph' }] },
            { type: 'column', content: [{ type: 'paragraph' }] },
            { type: 'column', content: [{ type: 'paragraph' }] },
          ],
        },
      ],
    };
    expectInvalid(one);
    expectInvalid(three);
  });

  it('the slash insert shape is a valid two-column document', () => {
    const schema = getEditorSchema();
    const doc = { type: 'doc', content: [emptyColumnsContent()] };
    expectValid(doc as JSONContent);
    const built = schema.nodeFromJSON(doc);
    built.check();
    const columns = findNode(built, 'columns') as { node: Node };
    expect(columns.node.childCount).toBe(2);
    columns.node.forEach((column) => {
      expect(column.childCount).toBe(1);
      expect(column.firstChild?.type.name).toBe('paragraph');
      expect(column.firstChild?.content.size).toBe(0);
    });
  });

  it('never nests a columns block inside a column (card rule)', () => {
    const nested = {
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            {
              type: 'column',
              content: [
                {
                  type: 'columns',
                  content: [
                    { type: 'column', content: [{ type: 'paragraph' }] },
                    { type: 'column', content: [{ type: 'paragraph' }] },
                  ],
                },
              ],
            },
            { type: 'column', content: [{ type: 'paragraph' }] },
          ],
        },
      ],
    };
    expectInvalid(nested);
    // The exclusion is structural: the column expression names every block
    // except columns and must not grow a `columns` entry silently.
    expect(COLUMN_CONTENT).not.toContain('columns');
  });

  it('gives the block a blockId through the ensureBlockIds plugin', () => {
    const doc = repaired(columnsDoc());
    const columns = findNode(doc, 'columns');
    expect(columns).not.toBeNull();
    expect((columns as { node: Node }).node.attrs['blockId']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(BLOCK_ID_TYPES).toContain('columns');
  });
});

describe('tile slots reach into the columns (card B3 + U3)', () => {
  function docWithPositions(): { doc: Node; textPos: number; columnGapPos: number } {
    const schema = getEditorSchema();
    const doc = schema.nodeFromJSON(columnsDoc());
    let textPos = -1;
    doc.descendants((node, pos) => {
      if (textPos === -1 && node.type.name === 'text' && node.text === 'Linker Text') {
        textPos = pos;
      }
      return true;
    });
    // A gap inside the columns block but not inside a paragraph (between
    // the two columns nodes): a press there resolves to the whole block.
    const columns = findNode(doc, 'columns') as { node: Node; pos: number };
    const columnGapPos = columns.pos + columns.node.child(0).nodeSize + 1;
    return { doc, textPos, columnGapPos };
  }

  it('moves a paragraph to slots INSIDE both columns (into, between, out)', () => {
    const { doc, textPos } = docWithPositions();
    const range = objectRangeAtPos(doc, textPos);
    expect(range?.typeName).toBe('paragraph');
    const slots = validSlotsFor(doc, range as NonNullable<typeof range>);
    const inColumns = slots.filter((slot) => slot.parentType === 'column');
    // Every column offers at least the before/after gaps of its blocks.
    const left = inColumns.filter((slot) => slot.parentDepth === 2);
    expect(left.length).toBeGreaterThanOrEqual(2);
    const distinctParents = new Set(inColumns.map((slot) => slot.parentPos));
    expect(distinctParents.size).toBe(2);
    // Moving back out to the top level is a slot too.
    expect(slots.some((slot) => slot.parentDepth === 0)).toBe(true);
  });

  it('offers NO column slot when the whole columns block moves (no nesting)', () => {
    const { doc, columnGapPos } = docWithPositions();
    const range = objectRangeAtPos(doc, columnGapPos);
    expect(range?.typeName).toBe('columns');
    const slots = validSlotsFor(doc, range as NonNullable<typeof range>);
    expect(slots.filter((slot) => slot.parentType === 'column')).toEqual([]);
    // Outside slots remain (the block moves in the page).
    expect(slots.some((slot) => slot.parentDepth === 0)).toBe(true);
  });
});

describe('markdown round trip through the columns markers (card U3)', () => {
  it('writes the columns sequentially between comment markers', () => {
    const schema = getEditorSchema();
    const doc = schema.nodeFromJSON(columnsDoc());
    const markdown = docToMarkdown(doc.toJSON() as JSONContent);
    const openIndex = markdown.indexOf('<!-- moniki:columns');
    const firstColumn = markdown.indexOf(COLUMN_MARKER);
    const closeIndex = markdown.indexOf(COLUMNS_CLOSE_MARKER);
    expect(openIndex).toBeGreaterThanOrEqual(0);
    expect(firstColumn).toBeGreaterThan(openIndex);
    expect(markdown.split(COLUMN_MARKER).length - 1).toBe(2);
    expect(closeIndex).toBeGreaterThan(firstColumn);
    // sequential: every left-column text appears before every right one
    expect(markdown.indexOf('Linker Text')).toBeLessThan(markdown.indexOf('Achtung'));
    expect(markdown.indexOf('Vor dem Block')).toBeLessThan(openIndex);
    expect(markdown.indexOf('Nach dem Block')).toBeGreaterThan(closeIndex);
  });

  it('round trips doc -> markdown -> doc without losing structure', () => {
    const schema = getEditorSchema();
    const doc = schema.nodeFromJSON(columnsDoc());
    const markdown = docToMarkdown(doc.toJSON() as JSONContent);
    const back = markdownToDoc(markdown);
    expectValid(back);
    const normalized = withoutIds(back);
    const original = withoutIds(doc.toJSON() as JSONContent);
    expect(normalized).toEqual(original);
  });

  it('keeps the columns blockId in the opening marker', () => {
    const json = repaired(columnsDoc()).toJSON() as JSONContent;
    const markdown = docToMarkdown(json);
    const columnsBlock = (json.content ?? []).find((block) => block.type === 'columns');
    const blockId = String(columnsBlock?.attrs?.['blockId']);
    expect(markdown).toContain(`<!-- moniki:columns id=${blockId} -->`);
    const back = markdownToDoc(markdown);
    const restored = (back.content ?? []).find((block) => block.type === 'columns');
    expect(restored?.attrs?.['blockId']).toBe(blockId);
  });

  it('imports a rich document with marks, lists, code, panel, details, status', () => {
    const markdown = [
      '# Titel **fett** und *kursiv*',
      '',
      'Text mit `Code`, ~~str~~, <u>unter</u>, <mark>hell</mark> und',
      '[einem Link](https://example.com/x) plus [STATUS: In Arbeit].',
      '',
      '![Bild](attachments/datei.pdf)',
      '',
      '- Punkt 1',
      '- Punkt 2',
      '  - Unterlist',
      '',
      '1. Erst',
      '2. Zweit',
      '',
      '- [ ] offen',
      '- [x] erledigt',
      '',
      '> Zitat',
      '',
      '> [!WARNING]',
      '> Achtung',
      '',
      '```ts',
      'const a = 1;',
      '```',
      '',
      '```mermaid',
      'graph TD;',
      '```',
      '',
      '<details open>',
      '<summary>Klapptext</summary>',
      'Versteckter Absatz',
      '</details>',
      '',
      '[[TOC]]'.replace('TOC', '_TOC_'),
      '',
      '| Kopf |',
      '| --- |',
      '| Wert |',
      '',
      '---',
    ].join('\n');
    const doc = markdownToDoc(markdown);
    expectValid(doc);
    const types = (doc.content ?? []).map((block) => block.type);
    expect(types).toEqual([
      'heading',
      'paragraph',
      'image',
      'bulletList',
      'orderedList',
      'taskList',
      'blockquote',
      'panel',
      'codeBlock',
      'mermaid',
      'details',
      'toc',
      'table',
      'horizontalRule',
    ]);
    // And the export of the imported document lands on the same text —
    // the round trip is a fixpoint.
    const schema = getEditorSchema();
    const rebuilt = schema.nodeFromJSON(doc);
    rebuilt.check();
    const markdownAgain = docToMarkdown(rebuilt.toJSON() as JSONContent);
    expect(markdownAgain).toBe(markdown.endsWith('\n') ? markdown : markdown + '\n');
  });

  it('keeps blocks inside the markers inside the columns on import', () => {
    const markdown = [
      'Aussen',
      '',
      '<!-- moniki:columns -->',
      '<!-- moniki:column -->',
      'Links drin',
      '',
      '<!-- moniki:column -->',
      'Rechts drin',
      '',
      '<!-- /moniki:columns -->',
      '',
      'Aussen2',
    ].join('\n');
    const doc = markdownToDoc(markdown);
    expectValid(doc);
    const columns = (doc.content ?? [])[1];
    expect(columns?.type).toBe('columns');
    const left = (columns?.content ?? [])[0];
    expect((left?.content ?? [])[0]?.content?.[0]?.text).toBe('Links drin');
    const right = (columns?.content ?? [])[1];
    expect((right?.content ?? [])[0]?.content?.[0]?.text).toBe('Rechts drin');
  });

  it('never lets a marker nest columns inside a column', () => {
    const markdown = [
      '<!-- moniki:columns -->',
      '<!-- moniki:column -->',
      '<!-- moniki:columns -->',
      '<!-- moniki:column -->',
      'Quatsch',
      '<!-- moniki:column -->',
      'Nochmal',
      '<!-- /moniki:columns -->',
      '<!-- moniki:column -->',
      'Rechts',
      '<!-- /moniki:columns -->',
    ].join('\n');
    const doc = markdownToDoc(markdown);
    expectValid(doc);
    const columns = (doc.content ?? [])[0];
    const left = (columns?.content ?? [])[0];
    // The inner marker lines stay text inside the left column — never a
    // second columns node.
    expect(JSON.stringify(left)).not.toContain('"columns"');
    JSON.stringify(left);
  });
});
