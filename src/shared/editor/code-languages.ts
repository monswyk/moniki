import { lowlight } from './extensions.js';

/**
 * Code block languages (card 26). The schema's lowlight instance starts with
 * the `common` grammar set (extensions.ts); everything beyond it is fetched
 * on demand — a grammar file only enters the bundle once a document actually
 * asks for its language. `loadCommon` decides the split from the runtime
 * registration state, so the set stays correct even when the `common` import
 * grows.
 */

/** i18n key of the plain-text option — `"plain"` is also its lowlight id. */
export const PLAIN_LANGUAGE = 'plaintext';

/** Languages offered by the editor's picker, sorted by label. Entries
 * outside `common` load their grammar on demand via `ensureLanguage`. 
/** `labelKey` is an `editor:` namespace key (rule e — no literal UI text);
 * the values live in `locales/en/editor.json`. */
export const CODE_LANGUAGES: readonly { id: string; labelKey: string }[] = [
  { id: 'bash', labelKey: 'langBash' },
  { id: 'c', labelKey: 'langC' },
  { id: 'cpp', labelKey: 'langCpp' },
  { id: 'csharp', labelKey: 'langCsharp' },
  { id: 'css', labelKey: 'langCss' },
  { id: 'diff', labelKey: 'langDiff' },
  { id: 'dockerfile', labelKey: 'langDockerfile' },
  { id: 'go', labelKey: 'langGo' },
  { id: 'graphql', labelKey: 'langGraphql' },
  { id: 'html', labelKey: 'langHtml' },
  { id: 'http', labelKey: 'langHttp' },
  { id: 'ini', labelKey: 'langIni' },
  { id: 'java', labelKey: 'langJava' },
  { id: 'javascript', labelKey: 'langJavascript' },
  { id: 'json', labelKey: 'langJson' },
  { id: 'kotlin', labelKey: 'langKotlin' },
  { id: 'lua', labelKey: 'langLua' },
  { id: 'markdown', labelKey: 'langMarkdown' },
  { id: 'perl', labelKey: 'langPerl' },
  { id: 'php', labelKey: 'langPhp' },
  { id: PLAIN_LANGUAGE, labelKey: 'langPlain' },
  { id: 'python', labelKey: 'langPython' },
  { id: 'r', labelKey: 'langR' },
  { id: 'ruby', labelKey: 'langRuby' },
  { id: 'rust', labelKey: 'langRust' },
  { id: 'scss', labelKey: 'langScss' },
  { id: 'shell', labelKey: 'langShell' },
  { id: 'sql', labelKey: 'langSql' },
  { id: 'swift', labelKey: 'langSwift' },
  { id: 'typescript', labelKey: 'langTypescript' },
  { id: 'xml', labelKey: 'langXml' },
  { id: 'yaml', labelKey: 'langYaml' },
];

/**
 * Grammar file loaders for languages outside the `common` set. Each import
 * becomes its own lazy chunk. Languages already registered need no loader —
 * `ensureLanguage` never reaches the map for them (see `loadCommon`).
 */
const EXTRA_LOADERS: Record<string, () => Promise<unknown>> = {
  dockerfile: () => import('highlight.js/lib/languages/dockerfile.js'),
  http: () => import('highlight.js/lib/languages/http.js'),
};

/** Is the grammar already registered in the shared lowlight instance? */
export function isLanguageLoaded(language: string): boolean {
  return lowlight.listLanguages().includes(language);
}

/**
 * Register a grammar that is missing from the shared lowlight instance.
 * Resolves once highlighting can use it; unknown or unshipped languages
 * resolve without effect (the lowlight extension then falls back to
 * automatic detection).
 */
export async function ensureLanguage(language: string): Promise<void> {
  if (isLanguageLoaded(language)) {
    return;
  }
  const load = EXTRA_LOADERS[language];
  if (load === undefined) {
    return;
  }
  const module = (await load()) as { default?: unknown };
  if (module.default === undefined || isLanguageLoaded(language)) {
    // The second check guards a re-entry while the import was in flight.
    return;
  }
  lowlight.register(language, module.default as Parameters<typeof lowlight.register>[1]);
}

/**
 * Ensure every language a document references. Returns the subset that was
 * missing before this call — `PageContent` renders the document only once
 * this resolves, so first paint highlights correctly (the lowlight plugin
 * recomputes only on document changes).
 */
export async function ensureLanguagesForDocument(languages: string[]): Promise<string[]> {
  const missing = [...new Set(languages)].filter((language) => !isLanguageLoaded(language));
  await Promise.all(missing.map((language) => ensureLanguage(language)));
  return missing;
}

/** All `language` attrs of code blocks in a parsed document JSON. */
export function collectCodeLanguages(json: unknown): string[] {
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) {
        walk(entry);
      }
      return;
    }
    if (typeof value !== 'object' || value === null) {
      return;
    }
    const record = value as Record<string, unknown>;
    if (record['type'] === 'codeBlock') {
      const rawAttrs = record['attrs'];
      if (typeof rawAttrs === 'object' && rawAttrs !== null) {
        const language = (rawAttrs as Record<string, unknown>)['language'];
        if (typeof language === 'string' && language !== '') {
          found.push(language);
        }
      }
    }
    walk(record['content']);
  };
  walk(json);
  return found;
}
