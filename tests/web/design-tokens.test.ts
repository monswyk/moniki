/**
 * Design-token discipline (cards 16 and U2): literal colors belong exclusively
 * to src/web/styles/tokens.css. The scan covers every .css, .ts(x) and .html
 * file under src/web; the only allowed literals outside tokens.css are the
 * brand SVG fills (#7AC943 / #0F1B2D, README §Brand — identical in all
 * themes). The structural half asserts the eight theme blocks of
 * docs/spec/design/README.md §Themes: every block defines all role variables
 * with the exact README values.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const WEB_DIR = fileURLToPath(new URL('../../src/web', import.meta.url));
const TOKENS = readFileSync(join(WEB_DIR, 'styles', 'tokens.css'), 'utf8');

const HEX_COLOR = /#[0-9a-fA-F]{3,6}(?![0-9a-zA-Z])/g;
const RGB_COLOR = /\brgba?\(/;
/** Brand fills allowed to appear inline (logo SVG), lowercase for comparison. */
const ALLOWED_HEX = new Set(['#7ac943', '#0f1b2d']);

const ROLE_VARIABLES = [
  '--bg',
  '--side',
  '--panel',
  '--card',
  '--soft',
  '--border',
  '--text',
  '--muted',
  '--accent',
] as const;

/** README §Themes table (id, dark?, role values in ROLE_VARIABLES order). */
const THEMES: Array<[id: string, dark: boolean, values: Record<string, string>]> = [
  [
    'moniki',
    true,
    {
      bg: '#0b1526',
      side: '#0f1b2d',
      panel: '#13223a',
      card: '#1a2c48',
      soft: '#1f3352',
      border: '#253a5c',
      text: '#f4f6fa',
      muted: '#9fb0c8',
      accent: '#4f7cff',
    },
  ],
  [
    'fjord',
    true,
    {
      bg: '#0a141c',
      side: '#0f1c27',
      panel: '#13222f',
      card: '#1b2d3c',
      soft: '#1d3446',
      border: '#22384a',
      text: '#e3edf5',
      muted: '#9fb4c6',
      accent: '#4fb3d9',
    },
  ],
  [
    'mitternacht',
    true,
    {
      bg: '#090a18',
      side: '#101227',
      panel: '#14172d',
      card: '#1e2240',
      soft: '#232850',
      border: '#272c4c',
      text: '#e6e8f5',
      muted: '#a5aacb',
      accent: '#8b93ff',
    },
  ],
  [
    'kupfer',
    true,
    {
      bg: '#120e0c',
      side: '#1b1512',
      panel: '#211a16',
      card: '#2d241e',
      soft: '#33271f',
      border: '#372c25',
      text: '#f0e8e2',
      muted: '#b9aa9d',
      accent: '#e08a4f',
    },
  ],
  [
    'monikihell',
    false,
    {
      bg: '#e9edf4',
      side: '#f4f6fa',
      panel: '#ffffff',
      card: '#eef2f8',
      soft: '#e3eaf8',
      border: '#dce2ec',
      text: '#0f1b2d',
      muted: '#4a5a72',
      accent: '#4f7cff',
    },
  ],
  [
    'salbei',
    false,
    {
      bg: '#e8ece5',
      side: '#f2f5f0',
      panel: '#fbfcfa',
      card: '#eef2eb',
      soft: '#e3eae0',
      border: '#dbe2d6',
      text: '#1b2119',
      muted: '#56614f',
      accent: '#3f7a4a',
    },
  ],
  [
    'sand',
    false,
    {
      bg: '#efe8dd',
      side: '#f6f1e9',
      panel: '#fdfbf7',
      card: '#f4eee4',
      soft: '#efe5d8',
      border: '#e5dacb',
      text: '#24201a',
      muted: '#6a5f50',
      accent: '#b0582a',
    },
  ],
  [
    'lavendel',
    false,
    {
      bg: '#ebe8f4',
      side: '#f4f2fa',
      panel: '#fcfbff',
      card: '#f1eef9',
      soft: '#e9e4f7',
      border: '#e0dbee',
      text: '#1f1b2b',
      muted: '#5d5770',
      accent: '#6a4fc7',
    },
  ],
];

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...sourceFiles(path));
    } else if (/\.(css|tsx?|html)$/.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

function violationsIn(file: string): string[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line, index) => ({ line, number: index + 1 }))
    .flatMap(({ line, number }) => {
      const hits: string[] = [];
      for (const match of line.matchAll(HEX_COLOR)) {
        if (!ALLOWED_HEX.has(match[0].toLowerCase())) {
          hits.push(`${file}:${number}: ${line.trim()}`);
          break;
        }
      }
      if (RGB_COLOR.test(line)) {
        hits.push(`${file}:${number}: ${line.trim()}`);
      }
      return hits;
    });
}

/** Body of the `[data-theme='<id>'] { … }` block, empty when missing. */
function themeBlock(id: string): string {
  const match = TOKENS.match(new RegExp(`\\[data-theme='${id}'\\][^{]*\\{([^}]*)\\}`));
  return match?.[1] ?? '';
}

function declaredValue(block: string, variable: string): string | undefined {
  const value = block.match(new RegExp(`${variable}:\\s*([^;]+);`))?.[1];
  return value === undefined ? undefined : value.trim().toLowerCase();
}

describe('design token discipline', () => {
  it('keeps every literal color inside tokens.css (brand fills excepted)', () => {
    const files = sourceFiles(WEB_DIR).filter((file) => !file.endsWith('styles/tokens.css'));
    expect(files.length).toBeGreaterThan(0);
    const violations = files.flatMap(violationsIn);
    expect(violations).toEqual([]);
  });

  it('defines all nine role variables with the exact README values in every theme block', () => {
    for (const [id, dark, values] of THEMES) {
      const block = themeBlock(id);
      expect(block, `theme block [data-theme='${id}']`).not.toBe('');
      for (const variable of ROLE_VARIABLES) {
        expect(declaredValue(block, variable), `${id} ${variable}`).toBe(values[variable.slice(2)]);
      }
      // Primary buttons are inverted: label sits on the panel color.
      expect(declaredValue(block, '--on-primary'), `${id} --on-primary`).toBe('var(--panel)');
      expect(declaredValue(block, '--link'), `${id} --link`).toBe(dark ? '#6aa1ff' : '#2f5bea');
      expect(declaredValue(block, 'color-scheme'), `${id} color-scheme`).toBe(
        dark ? 'dark' : 'light',
      );
    }
  });

  it('carries the fixed status, code and brand colors once in :root', () => {
    const root = TOKENS.slice(0, TOKENS.indexOf('}', TOKENS.indexOf(':root {')));
    const fixed: Record<string, string> = {
      '--brand-green': '#7ac943',
      '--brand-ink': '#0f1b2d',
      '--success-bg': '#e6f4ea',
      '--success-text': '#1f6b3a',
      '--removed-bg': '#fdecec',
      '--removed-text': '#a3262a',
      '--warning-bg': '#fdf3e2',
      '--warning-text': '#8a5a12',
      // Card U6: the fixed code palette and the screen's published chip.
      '--code-bg': '#0b1020',
      '--code-ink': '#dce2ec',
      '--code-keyword': '#6aa1ff',
      '--code-string': '#7ac943',
      '--code-dim': '#9fb0c8',
      '--published-bg': '#e6f6f1',
      '--published-ink': '#0f766e',
    };
    for (const [variable, value] of Object.entries(fixed)) {
      expect(declaredValue(root, variable), variable).toBe(value);
    }
  });

  it('uses the inverted primary button (text fill, panel label)', () => {
    const layout = readFileSync(join(WEB_DIR, 'styles', 'layout.css'), 'utf8');
    const submit = layout.match(/\.card button\[type='submit'\] \{([^}]*)\}/)?.[1] ?? '';
    expect(submit, '.card button[type=submit] block').not.toBe('');
    expect(declaredValue(submit, 'background')).toBe('var(--text)');
    expect(declaredValue(submit, 'color')).toBe('var(--on-primary)');
  });
});
