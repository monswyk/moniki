/**
 * Gate check for i18n keys (spec 07):
 * 1. every key used in src/**\/*.ts(x) exists in locales/en,
 * 2. every key in locales/en is used somewhere,
 * 3. language packs under addons\/*\/locales contain only keys that exist in en.
 *
 * Used keys are string literals: t('ns:key'), t("ns:key"), i18nKey="ns:key".
 * Keys without a namespace resolve against the default namespace `common`.
 * Dynamic keys are allowed only via a `// i18n-keys: ns:a ns:b` comment line.
 *
 * Run with: tsx scripts/check-i18n.ts (part of `npm run gate`).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

export interface I18nProblem {
  kind: 'missing' | 'unused' | 'addon';
  key: string;
  location?: string;
}

export interface I18nCheckDirs {
  srcDir: string;
  localesDir: string;
  addonsDir?: string;
}

const T_CALL_PATTERN = /(?<![A-Za-z0-9_$])t\(\s*(['"])([^'"\n]+)\1/g;
const I18N_KEY_ATTR_PATTERN = /i18nKey=\{?\s*(['"])([^'"\n]+)\1/g;
const DYNAMIC_KEYS_COMMENT_PATTERN = /^\s*\/\/\s*i18n-keys:\s*(.+)$/;

interface Usage {
  key: string;
  location: string;
}

function resolveUsedKey(raw: string): string {
  return raw.includes(':') ? raw : `common:${raw}`;
}

function walkSourceFiles(dir: string): string[] {
  const found: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...walkSourceFiles(path));
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

/** Collects t()/i18nKey string literals and keys declared in `// i18n-keys:` comments. */
export function keyUsagesInFile(file: string): Usage[] {
  const text = readFileSync(file, 'utf8');
  const usages: Usage[] = [];
  const pushFromIndex = (raw: string, index: number): void => {
    const line = text.slice(0, index).split('\n').length;
    usages.push({ key: resolveUsedKey(raw), location: `${file}:${line}` });
  };
  for (const match of text.matchAll(T_CALL_PATTERN)) {
    if (match[2] !== undefined) {
      pushFromIndex(match[2], match.index ?? 0);
    }
  }
  for (const match of text.matchAll(I18N_KEY_ATTR_PATTERN)) {
    if (match[2] !== undefined) {
      pushFromIndex(match[2], match.index ?? 0);
    }
  }
  text
    .split('\n')
    .map((line) => DYNAMIC_KEYS_COMMENT_PATTERN.exec(line))
    .forEach((match, index) => {
      if (match?.[1] === undefined) {
        return;
      }
      for (const token of match[1].trim().split(/\s+/)) {
        usages.push({ key: resolveUsedKey(token), location: `${file}:${index + 1}` });
      }
    });
  return usages;
}

function flattenKeys(value: unknown, nodePath: string, out: Set<string>): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    if (nodePath.length > 0) {
      out.add(nodePath);
    }
    return;
  }
  for (const [child, nested] of Object.entries(value as Record<string, unknown>)) {
    flattenKeys(nested, nodePath ? `${nodePath}.${child}` : child, out);
  }
}

function namespaceFiles(dir: string): { ns: string; file: string }[] {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => ({ ns: basename(name, '.json'), file: join(dir, name) }));
}

function parseJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8')) as unknown;
}

/** Flattened "ns:key.path" set of a locale/pack directory, mapped to its source file. */
export function localeKeys(dir: string): Map<string, string> {
  const keys = new Map<string, string>();
  for (const { ns, file } of namespaceFiles(dir)) {
    const flat = new Set<string>();
    flattenKeys(parseJson(file), '', flat);
    for (const key of flat) {
      keys.set(`${ns}:${key}`, file);
    }
  }
  return keys;
}

export function checkI18n(dirs: I18nCheckDirs): I18nProblem[] {
  const enDir = join(dirs.localesDir, 'en');
  if (!existsSync(enDir)) {
    throw new Error(`check-i18n: core locale directory not found: ${enDir}`);
  }
  const enKeys = localeKeys(enDir);

  const used = new Map<string, string>();
  if (existsSync(dirs.srcDir)) {
    for (const file of walkSourceFiles(dirs.srcDir)) {
      for (const usage of keyUsagesInFile(file)) {
        if (!used.has(usage.key)) {
          used.set(usage.key, usage.location);
        }
      }
    }
  }

  const problems: I18nProblem[] = [];
  for (const [key, location] of used) {
    if (!enKeys.has(key)) {
      problems.push({ kind: 'missing', key, location });
    }
  }
  for (const [key, file] of enKeys) {
    if (!used.has(key)) {
      problems.push({ kind: 'unused', key, location: file });
    }
  }
  if (dirs.addonsDir !== undefined && existsSync(dirs.addonsDir)) {
    for (const entry of readdirSync(dirs.addonsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      // A pack may only contain keys that exist in the core language.
      for (const [key, file] of localeKeys(join(dirs.addonsDir, entry.name, 'locales'))) {
        if (!enKeys.has(key)) {
          problems.push({ kind: 'addon', key, location: file });
        }
      }
    }
  }
  return problems.sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) ||
      a.key.localeCompare(b.key) ||
      (a.location ?? '').localeCompare(b.location ?? ''),
  );
}

function main(): void {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const dirs: I18nCheckDirs = {
    srcDir: join(repoRoot, 'src'),
    localesDir: join(repoRoot, 'locales'),
    addonsDir: join(repoRoot, 'addons'),
  };
  const problems = checkI18n(dirs);
  if (problems.length > 0) {
    for (const problem of problems) {
      process.stderr.write(
        `check-i18n: ${problem.kind} key "${problem.key}"${
          problem.location ? ` (${problem.location})` : ''
        }\n`,
      );
    }
    process.exit(1);
  }
  process.stdout.write('check-i18n: OK\n');
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main();
}
