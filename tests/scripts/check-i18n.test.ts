import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkI18n, type I18nCheckDirs } from '../../scripts/check-i18n.js';

const fixturesRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'fixtures', 'i18n');

function fixtureDirs(name: string): I18nCheckDirs {
  return {
    srcDir: join(fixturesRoot, name, 'src'),
    localesDir: join(fixturesRoot, name, 'locales'),
    addonsDir: join(fixturesRoot, name, 'addons'),
  };
}

function summary(name: string): { kind: string; key: string }[] {
  return checkI18n(fixtureDirs(name)).map(({ kind, key }) => ({ kind, key }));
}

describe('check-i18n', () => {
  it('fails on used keys that are missing in locales/en', () => {
    expect(summary('missing')).toEqual([{ kind: 'missing', key: 'ns:gone' }]);
  });

  it('reports the source location of a missing key', () => {
    const [problem] = checkI18n(fixtureDirs('missing'));
    expect(problem?.location).toContain(join('missing', 'src', 'app.ts:4'));
  });

  it('fails on keys in locales/en that no code uses', () => {
    expect(summary('unused')).toEqual([{ kind: 'unused', key: 'ns:orphan' }]);
  });

  it('fails on pack keys that do not exist in the core language', () => {
    expect(summary('pack')).toEqual([{ kind: 'addon', key: 'ns:extra' }]);
  });

  it('accepts nested keys, the default namespace, i18nKey attributes and // i18n-keys lists', () => {
    expect(summary('clean')).toEqual([]);
  });
});
