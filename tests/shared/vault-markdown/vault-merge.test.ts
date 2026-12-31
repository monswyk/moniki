/**
 * Table-driven tests for the block-wise three-way merge (card V9, spec 13 §5).
 * Every case names base / own / foreign and pins the exact merged text, so
 * untouched blocks and separators are asserted byte for byte ("all other
 * bytes identical" comes from the case `untouched bytes` plus the per-case
 * expectations).
 */

import { describe, expect, it } from 'vitest';

import {
  VAULT_CONFLICT_BEGIN,
  VAULT_CONFLICT_END,
  changedVaultBlocks,
  countVaultConflicts,
  mergeVaultText,
  parseVaultMarkdown,
  resolveVaultConflict,
} from '../../../src/shared/vault-markdown/index.js';

const EOL = '\n';
const BLANK = `${EOL}${EOL}`;

interface MergeCase {
  name: string;
  base: string;
  own: string;
  foreign: string;
  text: string;
  conflicts: number;
}

function join(...blocks: string[]): string {
  return `${blocks.join(BLANK)}${EOL}`;
}

const A = '# Title';
const B = 'Second paragraph.';
const C = 'Third paragraph.';

const cases: MergeCase[] = [
  {
    name: 'no overlap: own edits one block, foreign edits another',
    base: join(A, B, C),
    own: join(A, 'Second paragraph (mine).', C),
    foreign: join(A, B, 'Third paragraph (theirs).'),
    text: join(A, 'Second paragraph (mine).', 'Third paragraph (theirs).'),
    conflicts: 0,
  },
  {
    name: 'same block, same edit: stored once',
    base: join(A, B, C),
    own: join(A, 'B changed.', C),
    foreign: join(A, 'B changed.', C),
    text: join(A, 'B changed.', C),
    conflicts: 0,
  },
  {
    name: 'foreign did not touch anything: own result byte for byte',
    base: join(A, B, C),
    own: join(A, B, C, 'Appended by me.'),
    foreign: join(A, B, C),
    text: join(A, B, C, 'Appended by me.'),
    conflicts: 0,
  },
  {
    name: 'own did not touch anything: foreign result byte for byte',
    base: join(A, B, C),
    own: join(A, B, C),
    foreign: join('Replaced title.', B, C),
    text: join('Replaced title.', B, C),
    conflicts: 0,
  },
  {
    name: 'insert at the same place: both texts survive, own first',
    base: join(A, C),
    own: join(A, 'Inserted by me.', C),
    foreign: join(A, 'Inserted by agent.', C),
    text: join(A, 'Inserted by me.', 'Inserted by agent.', C),
    conflicts: 0,
  },
  {
    name: 'own deletes a block foreign did not touch',
    base: join(A, B, C),
    own: join(A, C),
    foreign: join(A, B, 'Third paragraph (theirs).'),
    text: join(A, 'Third paragraph (theirs).'),
    conflicts: 0,
  },
  {
    name: 'deletion against change: conflict, foreign stays',
    base: join(A, B, C),
    own: join(A, C),
    foreign: join(A, 'B rewritten.', C),
    // own deleted the block: nothing between the markers
    text: join(A, [VAULT_CONFLICT_BEGIN, VAULT_CONFLICT_END, 'B rewritten.'].join(BLANK), C),
    conflicts: 1,
  },
  {
    name: 'same block changed by both: foreign stays, own marked above',
    base: join(A, B, C),
    own: join(A, 'B mine.', C),
    foreign: join(A, 'B theirs.', C),
    text: join(
      A,
      [VAULT_CONFLICT_BEGIN, 'B mine.', VAULT_CONFLICT_END, 'B theirs.'].join(BLANK),
      C,
    ),
    conflicts: 1,
  },
  {
    name: 'frontmatter: only own changed it',
    base: join('---\ntitle: Old\n---', A),
    own: join('---\ntitle: Mine\n---', A),
    foreign: join('---\ntitle: Old\n---', A, B),
    text: join('---\ntitle: Mine\n---', A, B),
    conflicts: 0,
  },
  {
    name: 'frontmatter: both changed it — foreign stays, own marked below',
    base: join('---\ntitle: Old\n---', A),
    own: join('---\ntitle: Mine\n---', A),
    foreign: join('---\ntitle: Theirs\n---', A),
    text: `---\ntitle: Theirs\n---${BLANK}${VAULT_CONFLICT_BEGIN}${BLANK}---\ntitle: Mine\n---\n${BLANK}${VAULT_CONFLICT_END}${BLANK}${A}${EOL}`,
    conflicts: 1,
  },
];

describe('mergeVaultText', () => {
  for (const testCase of cases) {
    it(testCase.name, () => {
      const result = mergeVaultText(testCase.base, testCase.own, testCase.foreign);
      expect(result.text).toBe(testCase.text);
      expect(result.conflicts).toBe(testCase.conflicts);
    });
  }

  it('untouched bytes: everything outside the conflict keeps gaps and raws', () => {
    const tail = 'keep the trailing spaces  ';
    const base = `# Head${EOL}${EOL}keep me exactly${EOL}${EOL}${B}${EOL}${EOL}${tail}${EOL}`;
    const own = `# Head${EOL}${EOL}keep me exactly${EOL}${EOL}B mine${EOL}${EOL}${tail}${EOL}`;
    const foreign = `# Head${EOL}${EOL}keep me exactly${EOL}${EOL}B theirs${EOL}${EOL}${tail}${EOL}`;
    const merged = mergeVaultText(base, own, foreign);
    expect(merged.conflicts).toBe(1);
    expect(merged.text.startsWith(`# Head${EOL}${EOL}keep me exactly${EOL}${EOL}`)).toBe(true);
    expect(merged.text.endsWith(`${VAULT_CONFLICT_END}${BLANK}B theirs${BLANK}${tail}${EOL}`)).toBe(
      true,
    );
  });

  it('an own-only merge equals own byte for byte', () => {
    const base = join(A, B, C);
    const own = `${A}${EOL}${EOL}B mine${EOL}${BLANK}${C}${EOL}`;
    const merged = mergeVaultText(base, own, base);
    expect(merged.text).toBe(own);
    expect(merged.conflicts).toBe(0);
  });
});

describe('conflicts in the merged text', () => {
  const merged = mergeVaultText(join(A, B, C), join(A, 'B mine.', C), join(A, 'B theirs.', C)).text;

  it('markers parse back as blocks and are counted', () => {
    expect(countVaultConflicts(merged)).toBe(1);
    // the marked region round-trips through the parser untouched
    const reparsed = parseVaultMarkdown(merged);
    const raws = reparsed.blocks.map((block) => block.raw);
    expect(raws).toContain(VAULT_CONFLICT_BEGIN);
    expect(raws).toContain(VAULT_CONFLICT_END);
    expect(reparsed.text).toBe(merged);
  });

  it('"use mine" keeps the own block and drops the foreign one', () => {
    const result = resolveVaultConflict(merged, 0, 'mine');
    expect(result).not.toBeNull();
    expect(result).toBe(join(A, 'B mine.', C));
    expect(countVaultConflicts(result!)).toBe(0);
  });

  it('"discard" keeps the foreign block and drops the own one', () => {
    const result = resolveVaultConflict(merged, 0, 'discard');
    expect(result).not.toBeNull();
    expect(result).toBe(join(A, 'B theirs.', C));
    expect(countVaultConflicts(result!)).toBe(0);
  });

  it('resolving an unknown index returns null', () => {
    expect(resolveVaultConflict(merged, 5, 'mine')).toBeNull();
  });

  it('deletion-vs-change: mine deletes, discard keeps foreign', () => {
    const deleted = mergeVaultText(join(A, B, C), join(A, C), join(A, 'B rewritten.', C)).text;
    expect(resolveVaultConflict(deleted, 0, 'mine')).toBe(join(A, C));
    expect(resolveVaultConflict(deleted, 0, 'discard')).toBe(join(A, 'B rewritten.', C));
  });
});

describe('changedVaultBlocks', () => {
  it('names the foreign block indices that differ from base', () => {
    expect(changedVaultBlocks(join(A, B, C), join(A, 'B theirs.', 'C theirs.'))).toEqual([1, 2]);
    expect(changedVaultBlocks(join(A, B, C), join(A, B, C))).toEqual([]);
    // an insertion shifts nothing: the new block itself is the change
    expect(changedVaultBlocks(join(A, B, C), join(A, 'Fresh.', B, C))).toEqual([1]);
  });
});
