import { describe, expect, it } from 'vitest';
import {
  POSITION_STEP,
  nextPosition,
  positionBetween,
  renumber,
} from '../../../../src/server/services/hierarchy/position.js';

/** Unit tests for the gap-based sibling positions (docs/spec/02, card 12). */
describe('nextPosition', () => {
  it('starts at one full step for an empty sibling list', () => {
    expect(nextPosition([])).toBe(POSITION_STEP);
  });

  it('appends one full step past the maximum, in any input order', () => {
    expect(nextPosition([1024])).toBe(2048);
    expect(nextPosition([3072, 1024, 2048])).toBe(4096);
  });

  it('handles irregular gaps from previous midpoints', () => {
    expect(nextPosition([1024, 1536, 1280])).toBe(2560);
  });
});

describe('positionBetween', () => {
  it('returns the midpoint between two neighbours', () => {
    expect(positionBetween(1024, 2048)).toBe(1536);
    expect(positionBetween(1024, 1536)).toBe(1280);
  });

  it('floors odd midpoints', () => {
    expect(positionBetween(5, 8)).toBe(6);
  });

  it('appends one full step when there is no upper neighbour', () => {
    expect(positionBetween(3072)).toBe(4096);
    expect(positionBetween(0)).toBe(POSITION_STEP);
  });

  it('halves from the lower anchor when there is no lower neighbour', () => {
    expect(positionBetween(undefined, 1024)).toBe(512);
    expect(positionBetween(undefined, 2)).toBe(1);
  });

  it('treats a missing both-sides call as a fresh first sibling', () => {
    expect(positionBetween()).toBe(POSITION_STEP);
  });

  it('returns null when no integer fits between the neighbours', () => {
    expect(positionBetween(1024, 1025)).toBeNull();
    expect(positionBetween(undefined, 1)).toBeNull();
  });

  it('throws on a non-increasing neighbour pair (caller bug)', () => {
    expect(() => positionBetween(2048, 1024)).toThrow(/before must be < after/);
    expect(() => positionBetween(1024, 1024)).toThrow(/before must be < after/);
  });
});

describe('renumber', () => {
  it('returns nothing for an empty list', () => {
    expect(renumber([])).toEqual([]);
  });

  it('rewrites a squeezed list to full steps in position order', () => {
    // 'a' already sits on the grid and is not rewritten (see next test).
    expect(
      renumber([
        { id: 'a', position: 1024 },
        { id: 'b', position: 1025 },
        { id: 'c', position: 1026 },
      ]),
    ).toEqual([
      { id: 'b', position: 2048 },
      { id: 'c', position: 3072 },
    ]);
  });

  it('keeps the relative order of unsorted input', () => {
    expect(
      renumber([
        { id: 'c', position: 4 },
        { id: 'a', position: 2 },
        { id: 'b', position: 3 },
      ]),
    ).toEqual([
      { id: 'a', position: 1024 },
      { id: 'b', position: 2048 },
      { id: 'c', position: 3072 },
    ]);
  });

  it('breaks position ties deterministically by id', () => {
    expect(
      renumber([
        { id: 'z', position: 7 },
        { id: 'y', position: 7 },
      ]),
    ).toEqual([
      { id: 'y', position: 1024 },
      { id: 'z', position: 2048 },
    ]);
  });

  it('omits rows that already sit on the renumbered grid', () => {
    expect(
      renumber([
        { id: 'a', position: 1024 },
        { id: 'b', position: 2048 },
        { id: 'c', position: 2049 },
      ]),
    ).toEqual([{ id: 'c', position: 3072 }]);
  });

  it('gives positionBetween a working gap afterwards', () => {
    const squeezed = [
      { id: 'a', position: 10 },
      { id: 'b', position: 11 },
    ];
    const applied = new Map(squeezed.map((row) => [row.id, row.position]));
    // no gap between 10 and 11
    expect(positionBetween(10, 11)).toBeNull();
    for (const update of renumber(squeezed)) {
      applied.set(update.id, update.position);
    }
    const before = applied.get('a')!;
    const after = applied.get('b')!;
    expect(positionBetween(before, after)).toBe(1536);
  });
});
