import { describe, expect, it } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import { docToMarkdown, markdownToDoc } from '../../src/shared/markdown/index.js';
import { validateDoc } from '../../src/shared/editor/schema.js';

/**
 * Card D4 point 6: every node type and mark of the editor schema must
 * round-trip through doc → Markdown → doc. The comparison normalizes away
 * only the documented losses of spec 08 / this card: block ids (fresh ids on
 * import), status colors, attachment size/mime, image geometry attrs
 * (width/height/alt/align/attachmentId/title), table cell spans and widths.
 * Anything a future schema adds without a mapping must throw, naming the
 * node — never be dropped silently.
 */

const text = (t: string, marks?: { type: string; attrs?: Record<string, unknown> }[]) => ({
  type: 'text' as const,
  text: t,
  ...(marks === undefined ? {} : { marks }),
});

const para = (t: string): JSONContent => ({ type: 'paragraph', content: [text(t)] });

/** Deep-normalize for comparison: drop ids, documented-loss attrs and empty
 * attribute objects so only the semantically carried content stays. */
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalize);
  }
  if (value !== null && typeof value === 'object') {
    const node = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(node)) {
      if (item === undefined) {
        continue;
      }
      if (key === 'attrs' && item !== null && typeof item === 'object') {
        const attrs = { ...(item as Record<string, unknown>) };
        for (const [k, v] of Object.entries(attrs)) {
          if (v === null || v === undefined) {
            delete attrs[k]; // a null attribute and an absent one are the same doc state
          }
        }
        delete attrs['blockId'];
        if (node['type'] === 'status') {
          delete attrs['color'];
        }
        if (node['type'] === 'attachment') {
          delete attrs['size'];
          delete attrs['mime'];
        }
        if (node['type'] === 'image') {
          for (const loss of ['width', 'height', 'alt', 'align', 'attachmentId', 'title']) {
            delete attrs[loss];
          }
        }
        if (node['type'] === 'tableCell' || node['type'] === 'tableHeader') {
          delete attrs['colspan'];
          delete attrs['rowspan'];
          delete attrs['colwidth'];
          delete attrs['align'];
        }
        if (Object.keys(attrs).length === 0) {
          continue; // default attrs — the parser simply omits them
        }
        out['attrs'] = normalize(attrs);
        continue;
      }
      out[key] = normalize(item);
    }
    return out;
  }
  return value;
}

function roundTrip(doc: JSONContent): unknown {
  validateDoc(doc);
  const back = markdownToDoc(docToMarkdown(doc));
  validateDoc(back);
  return normalize(back);
}

const heading = (level: number, t: string): JSONContent => ({
  type: 'heading',
  attrs: { level },
  content: [text(t)],
});

const samples: [string, JSONContent][] = [
  [
    'headings 1-6',
    { type: 'doc', content: [1, 2, 3, 4, 5, 6].map((level) => heading(level, `H${level}`)) },
  ],
  [
    'all marks + hardBreak',
    {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            text('b', [{ type: 'bold' }]),
            text('+'),
            text('i', [{ type: 'italic' }]),
            { type: 'hardBreak' },
            text('c', [{ type: 'code' }]),
            text('s', [{ type: 'strike' }]),
            text('u', [{ type: 'underline' }]),
            text('h', [{ type: 'highlight' }]),
            text('l', [{ type: 'link', attrs: { href: 'https://example.com/x' } }]),
            text('m', [{ type: 'link', attrs: { href: 'moniki://page/abc#anchor' } }]),
          ],
        },
      ],
    },
  ],
  [
    'status inline',
    {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [text('state '), { type: 'status', attrs: { text: 'beta' } }],
        },
      ],
    },
  ],
  [
    'attachment inline',
    {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            text('see '),
            { type: 'attachment', attrs: { attachmentId: 'att-1', filename: 'a.pdf' } },
          ],
        },
      ],
    },
  ],
  [
    'images with and without caption',
    {
      type: 'doc',
      content: [
        { type: 'image', attrs: { src: '/a.png', caption: 'Cap' } },
        { type: 'image', attrs: { src: '/b.png', caption: null } },
      ],
    },
  ],
  [
    'code blocks',
    {
      type: 'doc',
      content: [
        { type: 'codeBlock', attrs: { language: 'js' }, content: [text('x = 1;')] },
        { type: 'codeBlock', attrs: { language: null }, content: [text('plain\nlines')] },
      ],
    },
  ],
  [
    'blockquote',
    { type: 'doc', content: [{ type: 'blockquote', content: [para('q1'), para('q2')] }] },
  ],
  [
    'panels all kinds',
    {
      type: 'doc',
      content: (['info', 'note', 'warning', 'success'] as const).map((kind) => ({
        type: 'panel',
        attrs: { kind },
        content: [para(`p-${kind}`)],
      })),
    },
  ],
  [
    'details open and closed',
    {
      type: 'doc',
      content: [true, false].map((open) => ({
        type: 'details',
        attrs: { open },
        content: [
          { type: 'detailsSummary', content: [text(`sum-${open}`)] },
          { type: 'detailsContent', content: [para('body')] },
        ],
      })),
    },
  ],
  [
    'lists',
    {
      type: 'doc',
      content: [
        { type: 'bulletList', content: [{ type: 'listItem', content: [para('i1')] }] },
        {
          type: 'orderedList',
          attrs: { start: 5 },
          content: [
            { type: 'listItem', content: [para('five')] },
            { type: 'listItem', content: [para('six')] },
          ],
        },
        {
          type: 'taskList',
          content: [
            { type: 'taskItem', attrs: { checked: true }, content: [para('done')] },
            { type: 'taskItem', attrs: { checked: false }, content: [para('open')] },
          ],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                para('outer'),
                { type: 'bulletList', content: [{ type: 'listItem', content: [para('inner')] }] },
              ],
            },
          ],
        },
      ],
    },
  ],
  [
    'table with header',
    {
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                { type: 'tableHeader', content: [para('h1')] },
                { type: 'tableHeader', content: [para('h2')] },
              ],
            },
            {
              type: 'tableRow',
              content: [
                { type: 'tableCell', content: [para('d1')] },
                { type: 'tableCell', content: [{ type: 'paragraph' }] },
              ],
            },
          ],
        },
      ],
    },
  ],
  [
    'toc, mermaid, rule',
    {
      type: 'doc',
      content: [
        { type: 'toc' },
        { type: 'mermaid', attrs: { code: 'graph TD;\nA-->B;' } },
        { type: 'horizontalRule' },
      ],
    },
  ],
  [
    'columns block',
    {
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { blockId: '0194c2c0-0000-7000-8000-0000000000aa' },
          content: [
            { type: 'column', content: [para('L')] },
            { type: 'column', content: [para('R')] },
          ],
        },
      ],
    },
  ],
  [
    'bpmn diagram (card D5)',
    {
      type: 'doc',
      content: [
        {
          type: 'bpmn',
          attrs: {
            xml: '<?xml version="1.0" encoding="UTF-8"?>\n<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="http://bpmn.io/schema/bpmn">\n  <bpmn:process id="P"><bpmn:startEvent id="S" name="Start &quot;heiss&quot;" /></bpmn:process>\n</bpmn:definitions>',
          },
        },
      ],
    },
  ],
  [
    'bpmn inside columns + sources containing backtick fences (card D5)',
    {
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { blockId: '0194c2c0-0000-7000-8000-0000000000c5' },
          content: [
            {
              type: 'column',
              content: [
                {
                  type: 'bpmn',
                  attrs: {
                    xml: '<bpmn:definitions id="d"><bpmn:textAnnotation id="n"><bpmn:text>use ``` fences ```` carefully</bpmn:text></bpmn:textAnnotation></bpmn:definitions>',
                  },
                },
              ],
            },
            { type: 'column', content: [para('R')] },
          ],
        },
        {
          type: 'mermaid',
          attrs: { code: 'graph TD\n  A["look at ``` inner fences"] --> B;' },
        },
      ],
    },
  ],
];

describe('markdown round trip (spec 08, card D4)', () => {
  for (const [name, doc] of samples) {
    it(`round-trips: ${name}`, () => {
      expect(roundTrip(doc)).toEqual(normalize(doc));
    });
  }

  it('never drops an unknown block silently', () => {
    expect(() => docToMarkdown({ type: 'doc', content: [{ type: 'futureBlock' }] })).toThrow(
      /cannot express node type "futureBlock"/,
    );
  });

  it('never drops an unknown inline node silently', () => {
    expect(() =>
      docToMarkdown({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'futureInline' }] }],
      }),
    ).toThrow(/cannot express node type "futureInline"/);
  });

  it('never drops an unknown mark silently', () => {
    expect(() =>
      docToMarkdown({
        type: 'doc',
        content: [{ type: 'paragraph', content: [text('x', [{ type: 'futureMark' }])] }],
      }),
    ).toThrow(/cannot express mark "futureMark"/);
  });

  it('refuses an attachment without its id', () => {
    expect(() =>
      docToMarkdown({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'attachment', attrs: { filename: 'x.bin' } }] },
        ],
      }),
    ).toThrow(/attachment "x\.bin" without its attachmentId/);
  });
});
