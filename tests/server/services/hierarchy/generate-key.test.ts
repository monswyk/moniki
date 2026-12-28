import { describe, expect, it } from 'vitest';
import { firstFreeKey } from '../../../../src/server/services/hierarchy/generateKey.js';

/**
 * Card L3 (docs/spec/10-lightweight-ux.md §2): the server derives the key
 * from the name when the create input omits it. This is the pure candidate
 * rule; the services feed it the taken keys of their own scope.
 */
const KEY_SHAPE = /^[a-z0-9-]{2,32}$/;

describe('firstFreeKey', () => {
  it('uses the slugified name when it is free', () => {
    expect(firstFreeKey('Test Org', 'space', new Set())).toBe('test-org');
    expect(firstFreeKey('  Zürich  ', 'space', new Set())).toBe('zurich');
  });

  it('falls back to the type name when the slug is shorter than two characters', () => {
    expect(firstFreeKey('Ä', 'space', new Set())).toBe('space');
    expect(firstFreeKey('§', 'space', new Set())).toBe('space');
    expect(firstFreeKey('!!', 'project', new Set())).toBe('project');
    expect(firstFreeKey('Ä', 'space', new Set(['space']))).toBe('space-2');
  });

  it('appends -2, -3, … on conflict inside the taken scope', () => {
    expect(firstFreeKey('Test Org', 'space', new Set(['test-org']))).toBe('test-org-2');
    expect(firstFreeKey('Test Org', 'space', new Set(['test-org', 'test-org-2']))).toBe(
      'test-org-3',
    );
  });

  it('keeps every candidate within the 32-character cap', () => {
    const long = 'x'.repeat(40); // slugifies to exactly 32 characters
    const first = firstFreeKey(long, 'project', new Set());
    expect(first).toBe('x'.repeat(32));
    const second = firstFreeKey(long, 'project', new Set([first]));
    expect(second).toBe('x'.repeat(30) + '-2');
    expect(second.length).toBe(32);
  });

  it('drops a trailing hyphen the truncation cut out of the prefix', () => {
    const base = 'a'.repeat(28) + '-z'; // 30 characters
    const taken = new Set([base, ...Array.from({ length: 8 }, (_, i) => `${base}-${i + 2}`)]);
    // -10 truncates to 29 characters, which ends on the hyphen; the
    // candidate is the trimmed 28-character prefix plus the suffix.
    const candidate = firstFreeKey(base, 'project', taken);
    expect(candidate).toBe('a'.repeat(28) + '-10');
    expect(candidate).toMatch(KEY_SHAPE);
  });

  it('produces schema-valid keys for any input name', () => {
    for (const name of ['Ä', '§!!', 'Ünicode Náme', 'a'.repeat(50), 'a', 'Hello World']) {
      expect(firstFreeKey(name, 'space', new Set())).toMatch(KEY_SHAPE);
    }
  });
});
