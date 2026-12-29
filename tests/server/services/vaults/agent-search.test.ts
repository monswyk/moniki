// Card V4 review round 1: the vault_search guard and the scan-frontier cursor.
// scanVaultFiles is the pure scan behind the vaults.agent_search handler, so the
// deadline/size stops that found nothing — the case that had no resumable cursor —
// are testable without racing a real 3 s deadline over /mcp.
import { describe, expect, it } from 'vitest';
import {
  assertSafePattern,
  scanVaultFiles,
} from '../../../../src/server/services/vaults/agent-tools.js';
import { ValidationError } from '../../../../src/server/services/errors.js';

/** The guard answers a ValidationError; the agent guidance lives in the issues. */
function guardMessage(pattern: string): string {
  try {
    assertSafePattern(pattern);
  } catch (error) {
    if (error instanceof ValidationError) {
      return error.issues.map((issue) => issue.message).join(' ');
    }
    throw error;
  }
  throw new Error(`pattern unexpectedly accepted: ${pattern}`);
}

describe('vault_search pattern guard (review round 1)', () => {
  const dangerous = [
    '^(a{2,9})+$',
    '^(a{2,50})+$',
    '(?:a{2,})+',
    '((a)){100}',
    '(a|b){100}',
    '(a+)+',
    '(a|aa)+',
    '(?:a|b){2,}',
    '(see )+(note)',
  ];
  const safe = ['D\\w+', '(a|b)', '(\\d{2,4})', '\\(Deadline\\)', 'TODO: (fix|open)'];

  it.each(dangerous)('rejects the catastrophic shape %s before it can run', (pattern) => {
    expect(guardMessage(pattern)).toMatch(/Pattern rejected/);
  });

  it.each(safe)('accepts the everyday pattern %s', (pattern) => {
    expect(() => assertSafePattern(pattern)).not.toThrow();
  });

  it('keeps rejecting backreferences and repetitions above 99', () => {
    expect(guardMessage('(a)\\1')).toMatch(/backreferences/);
    expect(guardMessage('a{100}')).toMatch(/above 99/);
  });
});

describe('vault_search scan frontier (review round 1)', () => {
  const files = [
    { id: 'a', path: 'a.md' },
    { id: 'b', path: 'b.md' },
  ];
  const noDeadline = Number.MAX_SAFE_INTEGER;

  it('a deadline stop without a single hit yields the frontier and resumes at the unscanned file', async () => {
    const contents: Record<string, string> = { a: 'nichts hier\n', b: 'gefunden\n' };
    const first = await scanVaultFiles({
      files,
      loadContent: async (id) => contents[id] ?? '',
      matches: () => false,
      limit: 10,
      contextLines: 1,
      deadline: 1_000,
      now: () => 2_000, // past the deadline, but the first file is always scanned
      resume: null,
    });
    expect(first.hits).toEqual([]);
    expect(first.stopped).toBe('deadline');
    expect(first.frontier).toEqual({ path: 'b.md', line: 0 });

    const resumed = await scanVaultFiles({
      files,
      loadContent: async (id) => contents[id] ?? '',
      matches: (line) => line === 'gefunden',
      limit: 10,
      contextLines: 1,
      deadline: noDeadline,
      resume: first.frontier,
    });
    expect(resumed.hits.map((hit) => [hit.path, hit.line])).toEqual([['b.md', 1]]);
    expect(resumed.stopped).toBe('done');
    expect(resumed.frontier).toBeNull();
  });

  it('a size stop without a single hit yields the frontier and resumes at the unscanned file', async () => {
    const contents: Record<string, string> = { a: 'x'.repeat(40), b: 'gefunden\n' };
    const first = await scanVaultFiles({
      files,
      loadContent: async (id) => contents[id] ?? '',
      matches: () => false,
      limit: 10,
      contextLines: 1,
      deadline: noDeadline,
      maxBytes: 10,
      resume: null,
    });
    expect(first.hits).toEqual([]);
    expect(first.stopped).toBe('size');
    expect(first.frontier).toEqual({ path: 'b.md', line: 0 });

    const resumed = await scanVaultFiles({
      files,
      loadContent: async (id) => contents[id] ?? '',
      matches: (line) => line === 'gefunden',
      limit: 10,
      contextLines: 1,
      deadline: noDeadline,
      maxBytes: 10,
      resume: first.frontier,
    });
    expect(resumed.hits.map((hit) => [hit.path, hit.line])).toEqual([['b.md', 1]]);
    expect(resumed.stopped).toBe('done');
  });

  it('a limit stop carries the frontier line and the continuation skips exactly what was answered', async () => {
    const one = [{ id: 'a', path: 'a.md' }];
    const options: Parameters<typeof scanVaultFiles>[0] = {
      files: one,
      loadContent: async () => 'x hit\nmitte\ny hit\n',
      matches: (line: string) => line.includes('hit'),
      limit: 1,
      contextLines: 0,
      deadline: noDeadline,
      resume: null,
    };
    const first = await scanVaultFiles({ ...options, resume: null });
    expect(first.hits.map((hit) => hit.line)).toEqual([1]);
    expect(first.stopped).toBe('limit');
    expect(first.frontier).toEqual({ path: 'a.md', line: 1 });

    const second = await scanVaultFiles({ ...options, resume: first.frontier });
    expect(second.hits.map((hit) => hit.line)).toEqual([3]);
    expect(second.stopped).toBe('limit');
    expect(second.frontier).toEqual({ path: 'a.md', line: 3 });

    const third = await scanVaultFiles({ ...options, resume: second.frontier });
    expect(third.hits).toEqual([]);
    expect(third.stopped).toBe('done');
    expect(third.frontier).toBeNull();
  });

  it('a scan that runs to the end reports done without a frontier', async () => {
    const scan = await scanVaultFiles({
      files,
      loadContent: async () => 'ruhetext\n',
      matches: () => false,
      limit: 10,
      contextLines: 1,
      deadline: noDeadline,
      resume: null,
    });
    expect(scan.stopped).toBe('done');
    expect(scan.frontier).toBeNull();
  });
});
