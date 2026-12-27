#!/usr/bin/env tsx
/**
 * Gate check (card L1): every production dependency must carry a license that
 * may be combined with Moniki's AGPL-3.0-only (docs/rules/hermes-rules.md
 * rule h). Fails on a license outside ALLOWED_LICENSES, on a missing license
 * field, and on `SEE LICENSE IN ...` placeholders — unless the package is
 * listed in LICENSE_EXCEPTIONS with a reason.
 *
 * SPDX expressions are evaluated over their OR/AND structure: an OR branch
 * counts when at least one branch is allowed (the branch Moniki actually
 * distributes under), an AND only when every branch is allowed.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** SPDX identifiers compatible with AGPL-3.0-only per rule h. GPL/LGPL in
 * version 3 may be combined through section 13 of the AGPL (elkjs is used
 * under GPL-3.0-or-later); OFL-1.1 covers fonts only. Judgements follow the
 * FSF license list (https://www.gnu.org/licenses/license-list.en.html). */
export const ALLOWED_LICENSES: ReadonlySet<string> = new Set([
  '0BSD',
  'AGPL-3.0-only',
  'AGPL-3.0-or-later',
  'Apache-2.0',
  'BlueOak-1.0.0', // permissive (ISC-like); notice condition mirrors GPL §10 requirements
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BSD-3-Clause-Clear',
  'CC0-1.0',
  // GPL v2 "or later" may be used under v3 (upgrade option), which section 13
  // combines with the AGPL; plain v2-only copyleft cannot and stays outside.
  'GPL-2.0-or-later',
  'GPL-3.0-only',
  'GPL-3.0-or-later',
  'ISC',
  'LGPL-2.1-or-later',
  'LGPL-3.0-only',
  'LGPL-3.0-or-later',
  'MIT',
  'MIT-0',
  'MPL-2.0',
  'OFL-1.1',
  'Unlicense',
]);

/** Documented per-package exceptions; the reason names why the combination is
 * acceptable although the license field alone would not pass. */
export interface LicenseException {
  package: string;
  reason: string;
}

export const LICENSE_EXCEPTIONS: readonly LicenseException[] = [
  {
    package: 'bpmn-js',
    reason:
      'bpmn.io license (MIT text plus the condition that the bpmn.io watermark stays visible); ' +
      'approved exception of docs/rules/hermes-rules.md rule h',
  },
  {
    package: 'khroma',
    reason:
      "package.json lacks a license field but the package ships a 'license' file with the MIT text " +
      '(verified in node_modules/khroma/license, 27.12.2026)',
  },
];

export interface LicenseProblem {
  name: string;
  version: string;
  license: string | null;
  message: string;
}

/** True when the SPDX expression (OR/AND, optional parentheses and
 * `WITH <exception>` suffix) is allowed under AGPL-3.0-only. */
export function expressionAllowed(expression: string): boolean {
  const cleaned = expression
    .trim()
    .replace(/^\((.*)\)$/s, '$1')
    .trim();
  const orParts = splitTopLevel(cleaned, ' OR ');
  if (orParts.length > 1) {
    return orParts.some(expressionAllowed);
  }
  const andParts = splitTopLevel(cleaned, ' AND ');
  if (andParts.length > 1) {
    return andParts.every(expressionAllowed);
  }
  const id = cleaned.split(/\s+WITH\s+/i)[0]?.trim() ?? cleaned;
  return ALLOWED_LICENSES.has(id);
}

/** Splits on a separator occurring outside parentheses. */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  const upper = text.toUpperCase();
  const needle = separator.toUpperCase();
  for (let index = 0; index < text.length;) {
    if (upper.startsWith(needle, index)) {
      if (depth === 0) {
        parts.push(current);
        current = '';
      } else {
        current += text.slice(index, index + separator.length);
      }
      index += separator.length;
      continue;
    }
    const char = text[index] ?? '';
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    current += char;
    index += 1;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

/** Evaluates one parsed npm package-lock ("packages" format, lockfile v3). */
export function checkLock(lock: unknown): LicenseProblem[] {
  const packages = (
    lock as {
      packages?: Record<
        string,
        { name?: string; version?: string; license?: unknown; dev?: boolean }
      >;
    }
  ).packages;
  if (packages === undefined) {
    throw new Error('package-lock.json has no "packages" section (lockfileVersion < 3?)');
  }
  const exceptions = new Map(LICENSE_EXCEPTIONS.map((entry) => [entry.package, entry.reason]));
  const problems: LicenseProblem[] = [];
  for (const [key, meta] of Object.entries(packages)) {
    if (key === '' || meta.dev === true) {
      continue; // workspace root and dev-only trees never ship
    }
    const name = key.split('node_modules/').pop();
    if (name === undefined || name === '') {
      continue;
    }
    const version = meta.version ?? 'unknown';
    if (exceptions.has(name)) {
      continue;
    }
    const declared = typeof meta.license === 'string' ? meta.license : null;
    if (declared === null) {
      problems.push({
        name,
        version,
        license: null,
        message: 'no license field and no documented exception',
      });
      continue;
    }
    if (!expressionAllowed(declared)) {
      problems.push({
        name,
        version,
        license: declared,
        message: `license "${declared}" is not allowed for AGPL-3.0-only`,
      });
    }
  }
  return problems;
}

function main(): void {
  const root = process.argv[2] ?? process.cwd();
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as unknown;
  const problems = checkLock(lock);

  // Human summary: license -> count over the production set.
  const packages = (lock as { packages: Record<string, { license?: unknown; dev?: boolean }> })
    .packages;
  const counts = new Map<string, number>();
  for (const [key, meta] of Object.entries(packages)) {
    if (key === '' || meta.dev === true) continue;
    const label = typeof meta.license === 'string' ? meta.license : '<none>';
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [license, count] of sorted) {
    console.log(`${String(count).padStart(4)}  ${license}`);
  }
  console.log(`\n${LICENSE_EXCEPTIONS.length} exception(s):`);
  for (const entry of LICENSE_EXCEPTIONS) {
    console.log(`  ${entry.package}: ${entry.reason}`);
  }
  if (problems.length > 0) {
    console.error(`\n${problems.length} license problem(s):`);
    for (const problem of problems) {
      console.error(`  ${problem.name}@${problem.version}: ${problem.message}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log('\nAll production dependencies are compatible with AGPL-3.0-only.');
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main();
}
