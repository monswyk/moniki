import { describe, expect, it } from 'vitest';
import { HEADING_LEVELS } from '../../src/shared/editor/extensions.js';
import { emptyDoc, getEditorSchema, validateDoc } from '../../src/shared/editor/schema.js';

/** A document that touches every core block (card 19, table added by card
 * 22) and every core mark. `code` is a separate run because it excludes the
 * other marks by schema. */
function kitchenSink(): unknown {
  return {
    type: 'doc',
    content: [
      {
        type: 'heading',
        attrs: { level: 2, blockId: '01987abc-0000-7000-8000-000000000001' },
        content: [{ type: 'text', text: 'Title' }],
      },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'rich ', marks: [{ type: 'bold' }] },
          {
            type: 'text',
            text: 'i u s h l',
            marks: [
              { type: 'italic' },
              { type: 'underline' },
              { type: 'strike' },
              { type: 'highlight' },
              { type: 'link', attrs: { href: 'https://example.com' } },
            ],
          },
          { type: 'text', text: ' code ', marks: [{ type: 'code' }] },
          { type: 'hardBreak' },
          { type: 'text', text: 'after' },
        ],
      },
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'bullet' }] }],
          },
        ],
      },
      {
        type: 'orderedList',
        attrs: { start: 1 },
        content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }],
      },
      {
        type: 'taskList',
        content: [
          {
            type: 'taskItem',
            attrs: { checked: true },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'todo' }] }],
          },
        ],
      },
      {
        type: 'blockquote',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'quoted' }] }],
      },
      {
        type: 'codeBlock',
        attrs: { language: 'typescript' },
        content: [{ type: 'text', text: 'const x = 1;' }],
      },
      { type: 'horizontalRule' },
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              {
                type: 'tableHeader',
                attrs: { colwidth: [120] },
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A' }] }],
              },
              {
                type: 'tableHeader',
                attrs: { colwidth: [180] },
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'B' }] }],
              },
            ],
          },
          {
            type: 'tableRow',
            content: [
              // Merged across both columns, widths kept per spanned column.
              {
                type: 'tableCell',
                attrs: { colspan: 2, colwidth: [120, 180] },
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'merged' }] }],
              },
            ],
          },
          {
            type: 'tableRow',
            content: [
              {
                type: 'tableCell',
                attrs: { rowspan: 1 },
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }],
              },
              { type: 'tableCell', content: [{ type: 'paragraph' }] },
            ],
          },
        ],
      },
    ],
  };
}

describe('editor schema (card 19)', () => {
  it('builds in plain Node from the core extensions', () => {
    const schema = getEditorSchema();
    for (const node of [
      'doc',
      'text',
      'paragraph',
      'heading',
      'bulletList',
      'orderedList',
      'listItem',
      'taskList',
      'taskItem',
      'blockquote',
      'codeBlock',
      'horizontalRule',
      'hardBreak',
      'table',
      'tableRow',
      'tableHeader',
      'tableCell',
    ]) {
      expect(schema.nodes, `node ${node}`).toHaveProperty(node);
    }
    for (const mark of ['bold', 'italic', 'underline', 'strike', 'code', 'highlight', 'link']) {
      expect(schema.marks, `mark ${mark}`).toHaveProperty(mark);
    }
    // The schema is a singleton — the server and every validateDoc call share it.
    expect(getEditorSchema()).toBe(schema);
    expect(HEADING_LEVELS).toEqual([1, 2, 3, 4]);
  });

  it('validateDoc accepts a sample using every core block and mark', () => {
    expect(() => validateDoc(kitchenSink())).not.toThrow();
  });

  it('validateDoc accepts a table with merged cells and colwidth (card 22)', () => {
    expect(() =>
      validateDoc({
        type: 'doc',
        content: [
          {
            type: 'table',
            content: [
              {
                type: 'tableRow',
                content: [
                  {
                    type: 'tableHeader',
                    attrs: { colwidth: [200] },
                    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'h' }] }],
                  },
                  { type: 'tableHeader', content: [{ type: 'paragraph' }] },
                ],
              },
              {
                type: 'tableRow',
                content: [
                  {
                    type: 'tableCell',
                    attrs: { colspan: 2, rowspan: 1, colwidth: [200, null] },
                    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'wide' }] }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    ).not.toThrow();
  });

  it('validateDoc accepts the panel block in every kind (card U6)', () => {
    const panelDoc = (kind: string | undefined): unknown => ({
      type: 'doc',
      content: [
        {
          type: 'panel',
          attrs: kind === undefined ? undefined : { kind },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'body' }] }],
        },
      ],
    });
    for (const kind of ['info', 'note', 'warning', 'success']) {
      expect(() => validateDoc(panelDoc(kind))).not.toThrow();
    }
    // No kind at all: the node default is `info`.
    expect(() => validateDoc(panelDoc(undefined))).not.toThrow();
    // An unknown kind stores unchanged and falls back to `info` on render
    // (readPanelKind) — validation stays tolerant like for blockId attrs.
    expect(() => validateDoc(panelDoc('danger'))).not.toThrow();
    // A panel needs block content; bare text children fail.
    expect(() =>
      validateDoc({
        type: 'doc',
        content: [{ type: 'panel', content: [{ type: 'text', text: 'x' }] }],
      }),
    ).toThrow();
  });

  it('validateDoc accepts the card 25 custom blocks (panel, details, status)', () => {
    expect(() =>
      validateDoc({
        type: 'doc',
        content: [
          {
            type: 'panel',
            attrs: { kind: 'warning', blockId: '01987abc-0000-7000-8000-000000000001' },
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
            attrs: { open: false, blockId: '01987abc-0000-7000-8000-000000000002' },
            content: [
              { type: 'detailsSummary', content: [{ type: 'text', text: 'More' }] },
              {
                type: 'detailsContent',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hidden' }] }],
              },
            ],
          },
        ],
      }),
    ).not.toThrow();
    // The `open` attr round-trips both ways and an empty summary is valid.
    expect(() =>
      validateDoc({
        type: 'doc',
        content: [
          {
            type: 'details',
            attrs: { open: true },
            content: [
              { type: 'detailsSummary' },
              { type: 'detailsContent', content: [{ type: 'paragraph' }] },
            ],
          },
        ],
      }),
    ).not.toThrow();
  });

  it('validateDoc rejects a panel inside a panel (card 25)', () => {
    expect(() =>
      validateDoc({
        type: 'doc',
        content: [
          {
            type: 'panel',
            content: [
              {
                type: 'panel',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }],
              },
            ],
          },
        ],
      }),
    ).toThrow(Error);
    // The status badge is inline: it lives in text, never as a block child.
    expect(() =>
      validateDoc({
        type: 'doc',
        content: [{ type: 'panel', content: [{ type: 'status', attrs: { text: 'x' } }] }],
      }),
    ).toThrow(Error);
  });

  it('validateDoc keeps the collapsible structure strict but composable (card 25)', () => {
    // A details without its summary is invalid …
    expect(() =>
      validateDoc({
        type: 'doc',
        content: [
          {
            type: 'details',
            content: [{ type: 'detailsContent', content: [{ type: 'paragraph' }] }],
          },
        ],
      }),
    ).toThrow(Error);
    // … and so is an empty detailsContent (block+).
    expect(() =>
      validateDoc({
        type: 'doc',
        content: [
          { type: 'details', content: [{ type: 'detailsSummary' }, { type: 'detailsContent' }] },
        ],
      }),
    ).toThrow(Error);
    // Both containers compose the other way round though: a details inside a
    // panel and a panel inside a details section.
    expect(() =>
      validateDoc({
        type: 'doc',
        content: [
          {
            type: 'panel',
            content: [
              {
                type: 'details',
                content: [
                  { type: 'detailsSummary' },
                  {
                    type: 'detailsContent',
                    content: [{ type: 'panel', content: [{ type: 'paragraph' }] }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    ).not.toThrow();
  });

  it('validateDoc accepts the canonical empty document', () => {
    expect(() => validateDoc(emptyDoc())).not.toThrow();
    expect(emptyDoc()).toEqual({ type: 'doc', content: [] });
  });

  it('validateDoc rejects unknown nodes, unknown marks and malformed content', () => {
    const rejects: unknown[] = [
      // Node types no card has introduced ('embed' stays a probe). The
      // card 19 "later cards" list has since been delivered: tables (22),
      // panels and mermaid (25/26) are part of the schema now.
      { type: 'doc', content: [{ type: 'embed' }] },
      // The comment mark belongs to card 24.
      {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'x', marks: [{ type: 'commentAnchor' }] }],
          },
        ],
      },
      // Content entries must be node JSON.
      { type: 'doc', content: [1] },
      // Not a doc at all.
      { type: 'paragraph' },
      'hello',
      [kitchenSink()],
      null,
      // Structurally wrong: a paragraph is not a list item.
      { type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'paragraph' }] }] },
    ];
    for (const bad of rejects) {
      expect(() => validateDoc(bad), JSON.stringify(bad)?.slice(0, 60)).toThrow(Error);
    }
  });

  it('names the rejection reason', () => {
    expect(() => validateDoc({ type: 'doc', content: [{ type: 'nope' }] })).toThrow(/nope/);
    expect(() => validateDoc({ type: 'page' })).toThrow(/"doc"/);
  });
});
