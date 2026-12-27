import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// Card L1: the generated production-dependency license list. Runs the real
// script over the real package-lock.json into a temporary file.
const outDir = mkdtempSync(join(tmpdir(), 'moniki-licenses-'));
const outFile = join(outDir, 'licenses.txt');

afterAll(() => {
  rmSync(outDir, { recursive: true, force: true });
});

describe('build-licenses', () => {
  it('writes name, version and license text of the production dependencies', () => {
    execFileSync(
      process.execPath,
      ['scripts/build-licenses.mjs', '--root', process.cwd(), '--out', outFile],
      { encoding: 'utf8' },
    );

    const text = readFileSync(outFile, 'utf8');

    expect(text).toContain('AGPL-3.0-only');
    expect(text).toContain('robust-predicates');
    expect(text).toContain('Unlicense');
    expect(text).toContain('elkjs');
    // khroma has no license field; the generator notes that explicitly.
    expect(text).toContain('khroma');
    expect(text).toContain('not declared in package.json');
    // A shipped license text must appear verbatim (MIT packages quote it).
    expect(text).toContain('Permission is hereby granted, free of charge');
    // Dev-only trees never appear: vitest itself is a dev dependency.
    const devOnly = text.includes('vitest@');
    expect(devOnly).toBe(false);
    expect(text).toMatch(/^={78}\n[^\n]+@\d/m);
  }, 60_000);
});
