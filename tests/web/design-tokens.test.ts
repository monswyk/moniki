/**
 * Design-token discipline (card 16): literal colors belong exclusively to
 * src/web/styles/tokens.css. This test scans every .css and .ts(x) file under
 * src/web for hex colors and rgb()/rgba() outside tokens.css. (The card names
 * `#[0-9a-f]{3,6}` and `rgb(`; rgba() is covered as well since it is the same
 * violation, and the hex pattern is case-insensitive by intent.)
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const WEB_DIR = fileURLToPath(new URL('../../src/web', import.meta.url));

const HEX_COLOR = /#[0-9a-fA-F]{3,6}(?![0-9a-zA-Z])/;
const RGB_COLOR = /\brgba?\(/;

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...sourceFiles(path));
    } else if (/\.(css|tsx?|ts)$/.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

function violationsIn(file: string): string[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => HEX_COLOR.test(line) || RGB_COLOR.test(line))
    .map(({ line, number }) => `${file}:${number}: ${line.trim()}`);
}

describe('design token discipline', () => {
  it('keeps every literal color inside tokens.css', () => {
    const files = sourceFiles(WEB_DIR).filter(
      (file) => !file.endsWith('styles/tokens.css') && !file.endsWith('.ts.map'),
    );
    expect(files.length).toBeGreaterThan(0);
    const violations = files.flatMap(violationsIn);
    expect(violations).toEqual([]);
  });

  it('lets system dark work while any explicit data-theme value is set', () => {
    // applyTheme always writes data-theme, so the system-dark media rule must
    // exclude only the explicit choices, not every attribute.
    const tokens = readFileSync(join(WEB_DIR, 'styles', 'tokens.css'), 'utf8');
    const mediaBlock = tokens.slice(
      tokens.indexOf('@media (prefers-color-scheme: dark)'),
      tokens.indexOf("[data-theme='dark'] {"),
    );
    expect(mediaBlock).toContain(":not([data-theme='light'])");
    expect(mediaBlock).toContain(":not([data-theme='dark'])");
    expect(tokens).toContain("[data-theme='dark'] {");
    expect(tokens).toContain("[data-theme='light'] {");
  });
});
