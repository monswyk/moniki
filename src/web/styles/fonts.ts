import type { FontComboId } from '../../shared/preferences/schema';

/**
 * Font combinations (card U9, README §Font combinations + Fonts.dc.html):
 * one heading/body pair per approved combination. All faces are
 * self-hosted — @fontsource packages (latin subset, exactly the listed
 * weights) or the Cooper Hewitt files from docs/spec/design/assets/ served
 * through public/fonts/. Nothing is ever requested from an external host.
 *
 * A combination's CSS is imported on demand and only for the combination
 * that is actually shown: the app-wide sync (App.tsx `FontSync`) loads just
 * the active one, the settings picker additionally loads all ten for its
 * thumbnails while the page is open. Applying a combination writes the four
 * content-scope CSS variables `--content-font-heading`,
 * `--content-font-body`, `--content-heading-weight` and
 * `--content-heading-transform` on `<html>` — card E3: only the page
 * content scope consumes them, the UI stays fixed Inter; tokens.css carries
 * the defaults of the default combination (`moniki`, Inter).
 */
export interface FontCombo {
  id: FontComboId;
  /** Display name from the README table (the picker localises it). */
  name: string;
  /** CSS font stack for headings, e.g. `'Lora', serif`. */
  headingFamily: string;
  /** Heading weight the combination prescribes (400–700). */
  headingWeight: number;
  /** CSS font stack for body text. */
  bodyFamily: string;
  /** README "headings uppercase" note (Plakativ, Feierlich). */
  uppercaseHeadings: boolean;
  /** Loads the @font-face CSS of this combination (dynamic import). */
  load: () => Promise<unknown>;
}

const moniki: FontCombo = {
  id: 'moniki',
  name: 'Moniki',
  headingFamily: "'Inter Variable', 'Inter', sans-serif",
  headingWeight: 700,
  bodyFamily: "'Inter Variable', 'Inter', sans-serif",
  uppercaseHeadings: false,
  load: () => Promise.resolve(null),
};

/** README order; ids are the shared storage ids (schema `FONT_COMBO_IDS`).
 * The `moniki` faces (Inter) are loaded globally by main.tsx, so its loader
 * resolves without importing anything. */
export const FONT_COMBOS: readonly FontCombo[] = [
  moniki,
  {
    id: 'klassisch',
    name: 'Klassisch',
    headingFamily: "'League Spartan', sans-serif",
    headingWeight: 700,
    bodyFamily: "'Libre Baskerville', serif",
    uppercaseHeadings: false,
    load: () =>
      Promise.all([
        import('@fontsource/league-spartan/latin-700.css'),
        import('@fontsource/libre-baskerville/latin-400.css'),
      ]),
  },
  {
    id: 'editorial',
    name: 'Editorial',
    headingFamily: "'Playfair Display', serif",
    headingWeight: 700,
    bodyFamily: "'Source Sans 3', sans-serif",
    uppercaseHeadings: false,
    load: () =>
      Promise.all([
        import('@fontsource/playfair-display/latin-700.css'),
        import('@fontsource/source-sans-3/latin-400.css'),
      ]),
  },
  {
    id: 'source',
    name: 'Source',
    headingFamily: "'Source Sans 3', sans-serif",
    headingWeight: 600,
    bodyFamily: "'Source Serif 4', serif",
    uppercaseHeadings: false,
    load: () =>
      Promise.all([
        import('@fontsource/source-sans-3/latin-600.css'),
        import('@fontsource/source-serif-4/latin-400.css'),
      ]),
  },
  {
    id: 'buch',
    name: 'Buch',
    headingFamily: "'Lora', serif",
    headingWeight: 700,
    bodyFamily: "'Lora', serif",
    uppercaseHeadings: false,
    load: () =>
      Promise.all([
        import('@fontsource/lora/latin-700.css'),
        import('@fontsource/lora/latin-400.css'),
      ]),
  },
  {
    id: 'zeitung',
    name: 'Zeitung',
    headingFamily: "'Merriweather', serif",
    headingWeight: 700,
    bodyFamily: "'Merriweather', serif",
    uppercaseHeadings: false,
    load: () =>
      Promise.all([
        import('@fontsource/merriweather/latin-700.css'),
        import('@fontsource/merriweather/latin-400.css'),
      ]),
  },
  {
    id: 'kraeftig',
    name: 'Kräftig',
    headingFamily: "'Oswald', sans-serif",
    headingWeight: 600,
    bodyFamily: "'Montserrat', sans-serif",
    uppercaseHeadings: false,
    load: () =>
      Promise.all([
        import('@fontsource/oswald/latin-600.css'),
        import('@fontsource/montserrat/latin-400.css'),
      ]),
  },
  {
    id: 'plakativ',
    name: 'Plakativ',
    headingFamily: "'Bebas Neue', sans-serif",
    headingWeight: 400,
    bodyFamily: "'Montserrat', sans-serif",
    uppercaseHeadings: true,
    load: () =>
      Promise.all([
        import('@fontsource/bebas-neue/latin-400.css'),
        import('@fontsource/montserrat/latin-400.css'),
      ]),
  },
  {
    id: 'feierlich',
    name: 'Feierlich',
    headingFamily: "'Cinzel', serif",
    headingWeight: 700,
    bodyFamily: "'Lora', serif",
    uppercaseHeadings: true,
    load: () =>
      Promise.all([
        import('@fontsource/cinzel/latin-700.css'),
        import('@fontsource/lora/latin-400.css'),
      ]),
  },
  {
    id: 'technisch',
    name: 'Technisch',
    headingFamily: "'Cooper Hewitt', sans-serif",
    headingWeight: 700,
    bodyFamily: "'Cooper Hewitt', sans-serif",
    uppercaseHeadings: false,
    load: () => import('./cooper-hewitt.css'),
  },
];

export function fontComboById(id: string): FontCombo | undefined {
  return FONT_COMBOS.find((combo) => combo.id === id);
}

/** Registry entry for a stored id that never yields undefined: unknown ids
 * (a `custom:<id>` is valid in the schema since U3; card U11 gives those
 * faces) display like the built-in default — the moniki combination. */
export function resolveFontCombo(id: string | undefined): FontCombo {
  return (id === undefined ? undefined : fontComboById(id)) ?? moniki;
}

/** One import per combination for the lifetime of the page — the module
 * system caches too, but this keeps callers free of repeated dynamic
 * imports and gives `loadAllFontCombos` a cheap no-op for loaded faces. */
const loadedCombos = new Map<string, Promise<void>>();

export function loadFontCombo(
  id: string,
  combos: readonly FontCombo[] = FONT_COMBOS,
): Promise<void> {
  let promise = loadedCombos.get(id);
  if (promise === undefined) {
    const combo = combos.find((candidate) => candidate.id === id);
    // Unknown ids (`custom:<id>` without loaded data) own their CSS elsewhere.
    promise = (combo?.load() ?? Promise.resolve()).then(() => undefined);
    loadedCombos.set(id, promise);
  }
  return promise;
}

/** Preloads every combination — only for the font picker while it is open
 * (Fonts.dc.html tiles paint each combination's own "Aa"). */
export function loadAllFontCombos(): Promise<void> {
  return Promise.all(FONT_COMBOS.map((combo) => loadFontCombo(combo.id))).then(() => undefined);
}

/** Paints a combination's picture for the page content scope: the four
 * `--content-*` variables on `<html>` (consumed only by the content scope,
 * card E3) plus its @font-face CSS. Unknown ids (the stored `fontCombo` is
 * a validated string and may hold a `custom:<id>` whose data is not at
 * hand) leave the current picture untouched. `combos` may extend the
 * registry with custom combinations (card U10) whose entries are built
 * from the API data. */
export function applyFontCombo(id: string, combos: readonly FontCombo[] = FONT_COMBOS): void {
  const combo = combos.find((candidate) => candidate.id === id);
  if (combo === undefined) {
    return;
  }
  const style = document.documentElement.style;
  style.setProperty('--content-font-heading', combo.headingFamily);
  style.setProperty('--content-font-body', combo.bodyFamily);
  style.setProperty('--content-heading-weight', String(combo.headingWeight));
  style.setProperty('--content-heading-transform', combo.uppercaseHeadings ? 'uppercase' : 'none');
  void loadFontCombo(id, combos);
}
