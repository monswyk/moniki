// Card E4 task 5: the gate fails when the help of an add-on language is
// incomplete compared to the English core. Contract: the same file list and
// the same headings (count and level per file — the heading text itself is
// translated), plus the Swiss-spelling guard for the German help.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const helpRoot = new URL('../../help/', import.meta.url);
const addonsRoot = new URL('../../addons/', import.meta.url);

function listFiles(language: string): string[] {
  return readdirSync(new URL(`${language}/`, helpRoot)).sort();
}

function read(language: string, file: string): string {
  return readFileSync(new URL(`${language}/${file}`, helpRoot), 'utf8');
}

/** Heading levels outside fenced code blocks, in file order. */
function headingLevels(markdown: string): number[] {
  const levels: number[] = [];
  let fence = false;
  for (const line of markdown.split('\n')) {
    if (/^```/u.test(line.trim())) {
      fence = !fence;
      continue;
    }
    if (!fence) {
      const match = line.match(/^(#{1,6})\s+\S/u);
      if (match !== null) {
        levels.push((match[1] ?? '').length);
      }
    }
  }
  return levels;
}

function addonLanguages(): string[] {
  return readdirSync(addonsRoot)
    .filter((name) => name.startsWith('lang-'))
    .map((name) => name.slice('lang-'.length))
    .sort();
}

describe('help completeness (card E4)', () => {
  const languages = readdirSync(helpRoot).sort();

  it('every add-on language ships a help folder and vice versa', () => {
    expect(languages).toEqual(['de', 'en', 'es', 'fr']);
    // English is the core language (spec 07), not an add-on pack.
    expect(addonLanguages()).toEqual(languages.filter((language) => language !== 'en'));
  });

  it.each(addonLanguages())('help/%s matches the English files and headings', (language) => {
    const files = listFiles('en');
    expect(files.length).toBeGreaterThan(0);
    expect(listFiles(language)).toEqual(files);
    for (const file of files) {
      expect(headingLevels(read(language, file)), `${language}/${file} headings`).toEqual(
        headingLevels(read('en', file)),
      );
    }
  });

  it('the German help is written in Swiss spelling (no ß)', () => {
    for (const file of listFiles('de')) {
      expect(read('de', file), `help/de/${file}`).not.toContain('\u00df');
    }
  });
});
