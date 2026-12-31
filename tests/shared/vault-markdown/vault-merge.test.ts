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
  findVaultConflicts,
  mergeVaultText,
  parseVaultMarkdown,
  resolveVaultConflict,
  vaultConflictEndMarker,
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
    // blocks=0: the foreign frontmatter sits above the begin marker, so no
    // foreign block follows the end marker
    text: `---\ntitle: Theirs\n---${BLANK}${VAULT_CONFLICT_BEGIN}${BLANK}---\ntitle: Mine\n---\n${BLANK}${vaultConflictEndMarker(0)}${BLANK}${A}${EOL}`,
    conflicts: 1,
  },
  {
    name: 'agent replaces one block by several: the end marker carries the count',
    base: join(A, B, C),
    own: join(A, 'B mine.', C),
    foreign: join(A, 'F1', 'F2', C),
    text: join(
      A,
      [VAULT_CONFLICT_BEGIN, 'B mine.', vaultConflictEndMarker(2), 'F1', 'F2'].join(BLANK),
      C,
    ),
    conflicts: 1,
  },
  {
    name: 'adjacent double edits collapse into one conflict with both foreign blocks',
    base: join(A, B, C),
    own: join(A, 'B mine.', 'C mine.'),
    foreign: join(A, 'B theirs.', 'C theirs.'),
    text: join(
      A,
      [
        VAULT_CONFLICT_BEGIN,
        'B mine.',
        'C mine.',
        vaultConflictEndMarker(2),
        'B theirs.',
        'C theirs.',
      ].join(BLANK),
    ),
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

describe('multi-block foreign regions (review round 1)', () => {
  // the agent replaced one block by two: the END marker says how many blocks
  // are foreign, so neither decision may lose or orphan the second one
  const replaced = mergeVaultText(
    join(A, B, C),
    join(A, 'B mine.', C),
    join(A, 'F1', 'F2', C),
  ).text;

  it('"use mine" drops the whole foreign region, no orphan survives', () => {
    expect(resolveVaultConflict(replaced, 0, 'mine')).toBe(join(A, 'B mine.', C));
    expect(countVaultConflicts(resolveVaultConflict(replaced, 0, 'mine')!)).toBe(0);
  });

  it('"discard" keeps every foreign block', () => {
    expect(resolveVaultConflict(replaced, 0, 'discard')).toBe(join(A, 'F1', 'F2', C));
  });

  // own and foreign changed two adjacent blocks each: the LCS merges them
  // into ONE conflict region holding two blocks on both sides
  const adjacent = mergeVaultText(
    join(A, B, C),
    join(A, 'B mine.', 'C mine.'),
    join(A, 'B theirs.', 'C theirs.'),
  ).text;

  it('adjacent double conflict: "use mine" leaves no "C theirs." orphan', () => {
    expect(countVaultConflicts(adjacent)).toBe(1);
    const mine = resolveVaultConflict(adjacent, 0, 'mine');
    expect(mine).toBe(join(A, 'B mine.', 'C mine.'));
    expect(mine).not.toContain('theirs');
  });

  it('adjacent double conflict: "discard" keeps both foreign blocks', () => {
    expect(resolveVaultConflict(adjacent, 0, 'discard')).toBe(join(A, 'B theirs.', 'C theirs.'));
  });

  it('findVaultConflicts joins multi-block regions with their real gaps', () => {
    const spans = findVaultConflicts(adjacent);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.ownText).toBe(`B mine.${BLANK}C mine.`);
    expect(spans[0]!.foreignText).toBe(`B theirs.${BLANK}C theirs.`);
    // exact offset contract (review round 2): both region slices reproduce
    // their texts byte for byte
    expect(adjacent.slice(spans[0]!.ownStart, spans[0]!.ownStart + spans[0]!.ownText.length)).toBe(
      `B mine.${BLANK}C mine.`,
    );
    expect(
      adjacent.slice(spans[0]!.foreignEnd - spans[0]!.foreignText.length, spans[0]!.foreignEnd),
    ).toBe(`B theirs.${BLANK}C theirs.`);
    const oneSided = findVaultConflicts(replaced);
    expect(oneSided[0]!.foreignText).toBe(`F1${BLANK}F2`);
  });

  it('a marker without the attribute still reads as one foreign block (legacy)', () => {
    const legacy = join(
      A,
      [VAULT_CONFLICT_BEGIN, 'B mine.', VAULT_CONFLICT_END, 'F1', 'F2'].join(BLANK),
      C,
    );
    expect(findVaultConflicts(legacy)[0]!.foreignText).toBe('F1');
    // the second block is not part of the conflict and simply stays put
    expect(resolveVaultConflict(legacy, 0, 'mine')).toBe(join(A, 'B mine.', 'F2', C));
    expect(resolveVaultConflict(legacy, 0, 'discard')).toBe(join(A, 'F1', 'F2', C));
  });

  it('frontmatter conflict resolves without eating neighbouring blocks', () => {
    const fm = mergeVaultText(
      join('---\ntitle: Old\n---', A),
      join('---\ntitle: Mine\n---', A),
      join('---\ntitle: Theirs\n---', A),
    ).text;
    const discarded = resolveVaultConflict(fm, 0, 'discard');
    expect(discarded).toBe(`---\ntitle: Theirs\n---${BLANK}${A}${EOL}`);
    // "use mine" swaps the document frontmatter byte for byte: the foreign
    // frontmatter above the begin marker must be gone entirely (round-2
    // blocker: it used to stay and the own one was split into the body)
    const mine = resolveVaultConflict(fm, 0, 'mine');
    expect(mine).toBe(`---\ntitle: Mine\n---${BLANK}${A}${EOL}`);
    expect(mine!.includes('title: Theirs')).toBe(false);
    expect(mine!.includes('moniki:conflict')).toBe(false);
    expect(countVaultConflicts(mine!)).toBe(0);
  });

  it('multi-key foreign frontmatter disappears fully on "use mine"', () => {
    // reviewer round-2 probe fixture, byte-exact
    const base = `---${EOL}title: old${EOL}---${EOL}${EOL}# Body${EOL}${EOL}Tail.`;
    const own = `---${EOL}title: mine${EOL}---${EOL}${EOL}# Body${EOL}${EOL}Tail.`;
    const foreign = `---${EOL}title: theirs${EOL}extra: 1${EOL}---${EOL}${EOL}# Body${EOL}${EOL}Tail.`;
    const merged = mergeVaultText(base, own, foreign).text;
    const mine = resolveVaultConflict(merged, 0, 'mine');
    expect(mine).toBe(`---${EOL}title: mine${EOL}---${EOL}${EOL}# Body${EOL}${EOL}Tail.`);
    expect(mine!.includes('title: theirs')).toBe(false);
    expect(mine!.includes('extra: 1')).toBe(false);
    const discarded = resolveVaultConflict(merged, 0, 'discard');
    expect(discarded).toContain('title: theirs');
    expect(discarded).toContain('extra: 1');
    expect(discarded!.includes('title: mine')).toBe(false);
    expect(discarded!.includes('# Body')).toBe(true);
    expect(discarded!.includes('Tail.')).toBe(true);
  });

  it('a frontmatter conflict resolves both deletion directions byte-exactly', () => {
    // foreign deleted the frontmatter, own changed it: "use mine" lifts the
    // own frontmatter to the head and closes the fence with a full blank line
    const lift = mergeVaultText(
      join('---\ntitle: Old\n---', A),
      join('---\ntitle: Mine\n---', A),
      join(A),
    ).text;
    expect(resolveVaultConflict(lift, 0, 'mine')).toBe(`---\ntitle: Mine\n---${BLANK}${A}${EOL}`);
    // own deleted the frontmatter, foreign changed it: "use mine" leaves no
    // frontmatter residue in front of the body
    const drop = mergeVaultText(
      join('---\ntitle: Old\n---', A),
      join(A),
      join('---\ntitle: Theirs\n---', A),
    ).text;
    expect(resolveVaultConflict(drop, 0, 'mine')).toBe(`${A}${EOL}`);
    expect(resolveVaultConflict(drop, 0, 'discard')).toBe(
      `---\ntitle: Theirs\n---${BLANK}${A}${EOL}`,
    );
  });

  it('a hand-edited blocks=9 overrun stays a body conflict, never an FM swap', () => {
    const overrun = join(
      '---\ntitle: Real\n---',
      VAULT_CONFLICT_BEGIN,
      'B mine.',
      '<!-- moniki:conflict-end blocks=9 -->',
      'F1',
    );
    const mine = resolveVaultConflict(overrun, 0, 'mine');
    expect(mine).toContain('---\ntitle: Real\n---');
    expect(mine).toContain('B mine.');
    expect(mine!.includes('title: Real\nB mine.')).toBe(false);
    expect(mine!.includes('F1')).toBe(false);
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
