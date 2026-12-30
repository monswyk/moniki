import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  frontmatterRegions,
  parseVaultMarkdown,
  serializeVaultMarkdown,
} from '../../../src/shared/vault-markdown/index.js';
import type {
  VaultBlockNode,
  VaultEditedDoc,
  VaultFrontmatter,
  VaultSourceDoc,
} from '../../../src/shared/vault-markdown/types.js';

/**
 * Card V2: the vault Markdown library must reproduce any file byte for byte
 * when nothing was edited, and rewrite only what was edited. 60 own fixture
 * files cover every supported construct; each carries typical edits with the
 * exact expected result. A seeded property test covers generated files for
 * LF, CRLF, missing final newline, tabs, umlauts and emoji.
 */

const FIXTURES = join(import.meta.dirname, '../../fixtures/vault-markdown');

interface EditOp {
  op: string;
  block?: number;
  path?: (string | number)[];
  text?: string;
  alt?: string;
  key?: string;
  value?: string | number | boolean;
  node?: VaultBlockNode;
  expect: string;
}

function resolve(node: unknown, path: (string | number)[]): Record<string, unknown> {
  let cur: unknown = node;
  for (const step of path) {
    cur = Array.isArray(cur)
      ? cur[step as number]
      : (cur as Record<string, unknown>)[step as string];
  }
  return cur as Record<string, unknown>;
}

function frontmatterProps(fm: VaultFrontmatter | null | undefined) {
  if (!fm) {
    return [];
  }
  return fm.lines
    .filter((line) => line.key !== undefined && line.value !== undefined)
    .map((line) => ({ key: line.key!, value: line.value! }));
}

function applyEdit(doc: VaultSourceDoc, original: string, op: EditOp): string {
  const nodes: VaultBlockNode[] = structuredClone(doc.blocks).map((b) => b.node);
  const ids = doc.blocks.map((b) => b.id);
  const props = frontmatterProps(doc.frontmatter).map((p) => ({ ...p }));
  switch (op.op) {
    case 'appendText': {
      const run = resolve(nodes[op.block!], op.path!) as Record<string, unknown>;
      run.text = `${run.text as string}${op.text}`;
      delete run.raw; // an edited run no longer corresponds to a source span
      break;
    }
    case 'setText': {
      const cell = resolve(nodes[op.block!], op.path!) as unknown;
      const runs = Array.isArray(cell) ? (cell as { text: string }[]) : [cell as { text: string }];
      runs.length = 0;
      runs.push({ text: op.text! });
      if (!Array.isArray(cell)) {
        (runs[0] as { text: string }).text = op.text!;
        delete (runs[0] as Record<string, unknown>).raw;
      }
      break;
    }
    case 'toggleChecked': {
      const item = resolve(nodes[op.block!], op.path!) as { checked?: boolean | null };
      item.checked = !(item.checked === true);
      break;
    }
    case 'codeText': {
      const block = nodes[op.block!] as { text: string };
      block.text = op.text!;
      break;
    }
    case 'rawAppend': {
      const block = nodes[op.block!] as { text: string };
      block.text = `${block.text}${op.text}`;
      break;
    }
    case 'imageAlt': {
      const img = resolve(nodes[op.block!], op.path!) as { alt?: string };
      img.alt = op.alt;
      break;
    }
    case 'deleteBlock': {
      nodes.splice(op.block!, 1);
      ids.splice(op.block!, 1);
      break;
    }
    case 'insertAfter': {
      nodes.splice(op.block! + 1, 0, op.node!);
      ids.splice(op.block! + 1, 0, 'inserted-block');
      break;
    }
    case 'fmSet': {
      const existing = props.find((p) => p.key === op.key);
      if (existing) {
        existing.value = op.value!;
      } else {
        props.push({ key: op.key!, value: op.value! });
      }
      break;
    }
    default:
      throw new Error(`unknown fixture op ${op.op}`);
  }
  const edited: VaultEditedDoc = {
    blocks: nodes.map((node, index) => ({ id: ids[index]!, node })),
    ...(props.length > 0 || doc.frontmatter ? { frontmatter: { props } } : {}),
  };
  return serializeVaultMarkdown(original, doc, edited);
}

describe('vault-markdown fixtures', () => {
  const names = readdirSync(FIXTURES)
    .filter((n) => n.endsWith('.md'))
    .sort();
  it('has at least 40 fixtures', () => {
    expect(names.length).toBeGreaterThanOrEqual(40);
  });

  for (const name of names) {
    describe(name, () => {
      const source = readFileSync(join(FIXTURES, name), 'utf8');
      const meta = JSON.parse(
        readFileSync(join(FIXTURES, name.replace(/\.md$/, '.json')), 'utf8'),
      ) as {
        edits: EditOp[];
      };
      const doc = parseVaultMarkdown(source);

      it('segments reassemble to the source exactly', () => {
        let rebuilt = doc.leading;
        doc.blocks.forEach((block, index) => {
          if (index > 0) {
            rebuilt += doc.gaps[index - 1]!;
          }
          rebuilt += block.raw;
        });
        rebuilt += doc.trailing;
        expect(doc.frontmatter ? doc.frontmatter.raw + rebuilt : rebuilt).toBe(source);
        for (const block of doc.blocks) {
          expect(source.slice(block.start, block.end)).toBe(block.raw);
        }
      });

      it('round-trips byte for byte without edits', () => {
        const edited: VaultEditedDoc = {
          blocks: doc.blocks.map((b) => ({ id: b.id, node: b.node })),
          ...(doc.frontmatter ? { frontmatter: { props: frontmatterProps(doc.frontmatter) } } : {}),
        };
        expect(serializeVaultMarkdown(source, doc, edited)).toBe(source);
      });

      for (const [index, op] of meta.edits.entries()) {
        it(`edit ${index} (${op.op}) rewrites exactly the expected bytes`, () => {
          expect(applyEdit(doc, source, op)).toBe(op.expect);
        });
      }
    });
  }
});

describe('vault-markdown property test', () => {
  const frags = [
    '# Überschrift\n',
    'Einfacher Text mit **Fett**, *Kursiv*, `Code` und [Link](https://a.b).\n',
    'Referenz [[Andere Seite#Kapitel|Alias]] und Einbettung ![[Bild.png]].\n',
    '- first item\n- second **item**\n  - nested item\n',
    '* loose a\n\n* loose b\n',
    '1. eins\n2. zwei\n',
    '- [ ] offen\n- [x] fertig\n',
    '| Alpha | Beta |\n|:------|-----:|\n| 1     | 2    |\n',
    '> Zitat mit **Markierung**\n',
    '> [!warning] Achtung\n> Text im Callout\n',
    '```js\nconst x = 1; // überträgt alles\n```\n',
    '```mermaid\ngraph TD; A-->B; %% Kommentar\n```\n',
    '---\n',
    '![Bild](img/naiv.png)\n',
    '<div>Html bleibt Roh</div>\n',
    'Text mit Fußnote[^x]\n\n[^x]: Hinweis\n',
    'Math $x_1$ bleibt Roh\n',
    'Kommentar %% hier %% bleibt Roh\n',
    '- item with tab-indent\n\t- child\n',
    'Emoji 🚀 und Umlaute öäü\n',
  ];
  function mulberry32(seed: number): () => number {
    let a = seed;
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  it('serialize(parse(x)) === x for 200 generated files', () => {
    const rnd = mulberry32(20261228);
    for (let caseIndex = 0; caseIndex < 200; caseIndex += 1) {
      const eol = rnd() < 0.3 ? '\r\n' : '\n';
      const parts: string[] = [];
      if (rnd() < 0.3) {
        parts.push(`---\ntitle: "T${caseIndex}"\ntags:\n  - a\n---\n`);
      }
      const count = 1 + Math.floor(rnd() * 5);
      for (let i = 0; i < count; i += 1) {
        parts.push(frags[Math.floor(rnd() * frags.length)]!);
        parts.push(rnd() < 0.25 ? '\n\n' : '\n');
      }
      let text = parts.join('');
      if (eol !== '\n') {
        text = text.replaceAll('\n', eol);
      }
      if (rnd() < 0.25 && text.endsWith('\n')) {
        text = text.slice(0, text.length - (eol === '\r\n' ? 2 : 1));
      }
      const doc = parseVaultMarkdown(text);
      const edited: VaultEditedDoc = {
        blocks: doc.blocks.map((b) => ({ id: b.id, node: b.node })),
        ...(doc.frontmatter ? { frontmatter: { props: frontmatterProps(doc.frontmatter) } } : {}),
      };
      const out = serializeVaultMarkdown(text, doc, edited);
      if (out !== text) {
        expect(out, `case ${caseIndex} diverged`).toBe(text);
      }
      expect(out).toBe(text);
    }
  });

  it('rejects a source doc parsed from a different text', () => {
    const doc = parseVaultMarkdown('# A\n');
    expect(() => serializeVaultMarkdown('# B\n', doc, { blocks: [] })).toThrow(/different text/);
  });
});

describe('frontmatter property editing (card V8b)', () => {
  const source = [
    '---',
    'title: "Beta" # keep',
    'rank: 42',
    'due: 2026-05-01',
    'tags: [alpha, "b c"]',
    'owners:',
    '  - ann',
    '  - bob',
    'nested:',
    '  a: 1',
    '  b: [2, 3]',
    '---',
    '',
    'Body text',
    '',
  ].join('\n');

  it('parses scalars, flow lists and block lists as chips', () => {
    const doc = parseVaultMarkdown(source);
    const props = frontmatterProps(doc.frontmatter);
    expect(props).toEqual([
      { key: 'title', value: 'Beta' },
      { key: 'rank', value: 42 },
      { key: 'due', value: '2026-05-01' },
      { key: 'tags', value: { items: ['alpha', 'b c'], style: 'flow', span: 1 } },
      { key: 'owners', value: { items: ['ann', 'bob'], style: 'block', span: 3 } },
    ]);
  });

  it('keeps non-chip YAML as text regions', () => {
    const doc = parseVaultMarkdown(source);
    expect(frontmatterRegions(doc)).toEqual([{ id: 7, text: 'nested:\n  a: 1\n  b: [2, 3]' }]);
  });

  it('rewrites one scalar line and nothing else', () => {
    const doc = parseVaultMarkdown(source);
    const props = frontmatterProps(doc.frontmatter).map((p) => ({ ...p }));
    props[0]!.value = 'Gamma';
    const out = serializeVaultMarkdown(source, doc, {
      frontmatter: { props },
      blocks: doc.blocks.map((b) => ({ id: b.id, node: b.node })),
    });
    expect(out.split('\n')[1]).toBe('title: "Gamma" # keep');
    expect(out.replace('title: "Gamma"', 'title: "Beta"')).toBe(source);
  });

  it('rewrites a flow list value and keeps the block shape of another', () => {
    const doc = parseVaultMarkdown(source);
    const props = frontmatterProps(doc.frontmatter).map((p) => ({ ...p }));
    props[3] = { key: 'tags', value: { items: ['alpha', 'b c', 'd'], style: 'flow', span: 1 } };
    const out = serializeVaultMarkdown(source, doc, {
      frontmatter: { props },
      blocks: doc.blocks.map((b) => ({ id: b.id, node: b.node })),
    });
    expect(out.split('\n')[4]).toBe('tags: [alpha, b c, d]');
    const untouched = out.replace('tags: [alpha, b c, d]', 'tags: [alpha, "b c"]');
    expect(untouched).toBe(source);
  });

  it('rewrites a block list over its whole span and removes one', () => {
    const doc = parseVaultMarkdown(source);
    let props = frontmatterProps(doc.frontmatter).map((p) => ({ ...p }));
    props[4] = { key: 'owners', value: { items: ['ann'], style: 'block', span: 3 } };
    let out = serializeVaultMarkdown(source, doc, {
      frontmatter: { props },
      blocks: doc.blocks.map((b) => ({ id: b.id, node: b.node })),
    });
    expect(out.split('\n').slice(5, 7)).toEqual(['owners:', '  - ann']);
    props = frontmatterProps(doc.frontmatter)
      .map((p) => ({ ...p }))
      .filter((p) => p.key !== 'owners');
    out = serializeVaultMarkdown(source, doc, {
      frontmatter: { props },
      blocks: doc.blocks.map((b) => ({ id: b.id, node: b.node })),
    });
    expect(out).not.toContain('owners:');
    expect(out).not.toContain('- ann');
    expect(out).not.toContain('- bob');
    expect(out).toContain('nested:');
  });

  it('edits a complex region as text and can delete it', () => {
    const doc = parseVaultMarkdown(source);
    const props = frontmatterProps(doc.frontmatter);
    const blocks = doc.blocks.map((b) => ({ id: b.id, node: b.node }));
    const replaced = serializeVaultMarkdown(source, doc, {
      frontmatter: { props, complex: [{ id: 7, text: 'nested:\n  a: 2' }] },
      blocks,
    });
    expect(replaced).toContain('nested:\n  a: 2\n---');
    expect(replaced).not.toContain('b: [2, 3]');
    const deleted = serializeVaultMarkdown(source, doc, {
      frontmatter: { props, complex: [{ id: 7, text: '' }] },
      blocks,
    });
    expect(deleted).not.toContain('nested:');
    expect(deleted).toContain('owners:');
  });

  it('adds a first property to a file without frontmatter', () => {
    const plain = 'Body text\n';
    const doc = parseVaultMarkdown(plain);
    expect(frontmatterRegions(doc)).toEqual([]);
    const out = serializeVaultMarkdown(plain, doc, {
      frontmatter: { props: [{ key: 'title', value: '' }] },
      blocks: doc.blocks.map((b) => ({ id: b.id, node: b.node })),
    });
    expect(out).toBe('---\ntitle: ""\n---\nBody text\n');
  });

  it('keeps CRLF files CRLF when a list chip changes', () => {
    const crlf = source.replaceAll('\n', '\r\n');
    const doc = parseVaultMarkdown(crlf);
    const props = frontmatterProps(doc.frontmatter).map((p) => ({ ...p }));
    props[3] = { key: 'tags', value: { items: ['x'], style: 'flow', span: 1 } };
    const out = serializeVaultMarkdown(crlf, doc, {
      frontmatter: { props },
      blocks: doc.blocks.map((b) => ({ id: b.id, node: b.node })),
    });
    expect(out.split('\r\n')[4]).toBe('tags: [x]');
    expect(out).not.toContain('\r\r');
    const line5 = out.split('\r\n')[5];
    expect(line5).toBe('owners:');
  });
});
