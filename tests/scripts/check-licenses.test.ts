import { describe, expect, it } from 'vitest';
import { checkLock, expressionAllowed, LICENSE_EXCEPTIONS } from '../../scripts/check-licenses.js';

interface LockEntry {
  version?: string;
  license?: unknown;
  dev?: boolean;
}

function lock(packages: Record<string, LockEntry>): unknown {
  return {
    lockfileVersion: 3,
    packages: {
      '': { name: 'moniki', version: '0.0.0', license: 'AGPL-3.0-only' },
      ...packages,
    },
  };
}

describe('expressionAllowed', () => {
  it('accepts permissive identifiers, parentheses, WITH suffixes and OR branches', () => {
    expect(expressionAllowed('MIT')).toBe(true);
    expect(expressionAllowed('ISC')).toBe(true);
    expect(expressionAllowed('(MPL-2.0 OR Apache-2.0)')).toBe(true);
    // elkjs dual license: Moniki distributes it under the GPL branch (card L1).
    expect(expressionAllowed('EPL-2.0 OR GPL-3.0-or-later')).toBe(true);
    expect(expressionAllowed('Apache-2.0 WITH LLVM-exception')).toBe(true);
    expect(expressionAllowed('MIT AND ISC')).toBe(true);
    expect(expressionAllowed('OFL-1.1')).toBe(true);
  });

  it('rejects incompatible, placeholder and unknown licenses', () => {
    expect(expressionAllowed('GPL-2.0-only')).toBe(false);
    expect(expressionAllowed('SEE LICENSE IN LICENSE')).toBe(false);
    expect(expressionAllowed('MIT AND GPL-2.0-only')).toBe(false);
    expect(expressionAllowed('Proprietary-1.0')).toBe(false);
  });
});

describe('checkLock', () => {
  it('passes for allowed production dependencies and skips dev trees', () => {
    const problems = checkLock(
      lock({
        'node_modules/left-pad': { version: '1.0.0', license: 'MIT' },
        'node_modules/elkjs': {
          version: '0.9.3',
          license: 'EPL-2.0 OR GPL-3.0-or-later',
        },
        'node_modules/vitest': { version: '4.0.0', license: 'MIT', dev: true },
        'node_modules/vitest/node_modules/evil': {
          version: '1.0.0',
          license: 'Proprietary-1.0',
          dev: true,
        },
      }),
    );

    expect(problems).toEqual([]);
  });

  it('names packages with an unknown license and packages without any', () => {
    const problems = checkLock(
      lock({
        'node_modules/odd-package': { version: '2.1.0', license: 'GPL-2.0-only' },
        'node_modules/silent-package': { version: '0.3.1' },
      }),
    );

    expect(problems.map((problem) => `${problem.name}@${problem.version}`)).toEqual([
      'odd-package@2.1.0',
      'silent-package@0.3.1',
    ]);
    expect(problems[0]?.message).toContain('GPL-2.0-only');
    expect(problems[1]?.message).toContain('no license field');
  });

  it('accepts the documented exceptions', () => {
    const names = LICENSE_EXCEPTIONS.map((entry) => entry.package);
    expect(names).toContain('bpmn-js');
    expect(names).toContain('khroma');

    const problems = checkLock(
      lock({
        'node_modules/bpmn-js': { version: '18.33.1', license: 'SEE LICENSE IN LICENSE' },
        'node_modules/khroma': { version: '2.1.0' },
      }),
    );

    expect(problems).toEqual([]);
  });
});
