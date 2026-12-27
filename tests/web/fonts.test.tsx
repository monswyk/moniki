// @vitest-environment jsdom
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { Mock } from 'vitest';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { FONT_COMBO_IDS } from '../../src/shared/preferences/schema';
import { AppRoutes } from '../../src/web/App';
import { applyFontCombo, FONT_COMBOS } from '../../src/web/styles/fonts';
import { ThemeProvider } from '../../src/web/theme';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

/**
 * Card U9: the combination registry (README ids), the «Fonts» page per
 * Fonts.dc.html (tiles apply CSS variables + save `fontCombo` through
 * preferences.update, thumbnails preload all ten combinations) and the font
 * picker on the tenant defaults page (defaultFontCombo). Every @font-face
 * CSS module is stubbed with a recorder, so the tests can see exactly which
 * combination CSS a dynamic import pulled in.
 */

const { loadedCss } = vi.hoisted(() => ({ loadedCss: [] as string[] }));

function recordCss(tag: string) {
  return () => {
    loadedCss.push(tag);
    return {};
  };
}

vi.mock('@fontsource/league-spartan/latin-700.css', recordCss('league-spartan/700'));
vi.mock('@fontsource/libre-baskerville/latin-400.css', recordCss('libre-baskerville/400'));
vi.mock('@fontsource/playfair-display/latin-700.css', recordCss('playfair-display/700'));
vi.mock('@fontsource/source-sans-3/latin-400.css', recordCss('source-sans-3/400'));
vi.mock('@fontsource/source-sans-3/latin-600.css', recordCss('source-sans-3/600'));
vi.mock('@fontsource/source-serif-4/latin-400.css', recordCss('source-serif-4/400'));
vi.mock('@fontsource/lora/latin-700.css', recordCss('lora/700'));
vi.mock('@fontsource/lora/latin-400.css', recordCss('lora/400'));
vi.mock('@fontsource/merriweather/latin-700.css', recordCss('merriweather/700'));
vi.mock('@fontsource/merriweather/latin-400.css', recordCss('merriweather/400'));
vi.mock('@fontsource/oswald/latin-600.css', recordCss('oswald/600'));
vi.mock('@fontsource/montserrat/latin-400.css', recordCss('montserrat/400'));
vi.mock('@fontsource/bebas-neue/latin-400.css', recordCss('bebas-neue/400'));
vi.mock('@fontsource/cinzel/latin-700.css', recordCss('cinzel/700'));
vi.mock('../../src/web/styles/cooper-hewitt.css', recordCss('cooper-hewitt'));

function me(role: 'admin' | 'user') {
  const tenant = { key: 'demo', name: 'Demo', role };
  return {
    user: { id: 'u1', name: 'Ada', email: 'ada@example.com', isInstanceAdmin: false },
    tenant,
    tenants: [tenant],
  };
}

const EFFECTIVE = {
  theme: 'monikihell',
  followSystem: false,
  lightTheme: 'monikihell',
  darkTheme: 'moniki',
  fontCombo: 'moniki',
};

const prefsLayer = (fontCombo: string) => ({
  preferences: { fontCombo },
  tenantSettings: {},
  effective: { ...EFFECTIVE, fontCombo },
});

function renderSettings(path: string, responses: Record<string, { body: unknown }>) {
  const fetchMock = mockFetch(responses);
  renderWithProviders(
    <ThemeProvider>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
      </MemoryRouter>
    </ThemeProvider>,
  );
  return fetchMock;
}

function putBodies(fetchMock: Mock, url: string): unknown[] {
  return fetchMock.mock.calls
    .filter(
      (call) =>
        (call[1] as RequestInit | undefined)?.method === 'PUT' && String(call[0]).endsWith(url),
    )
    .map((call) => JSON.parse(String((call[1] as RequestInit).body)));
}

function htmlVar(name: string): string {
  return document.documentElement.style.getPropertyValue(name);
}

const USER_BASE = {
  'GET /api/auth/me': { body: me('user') },
  'GET /api/me/preferences': { body: prefsLayer('moniki') },
};

installCleanup();

describe('combination registry (README §Font combinations)', () => {
  it('holds exactly the ten combinations in README order', () => {
    expect(FONT_COMBOS.map((combo) => combo.id)).toEqual([...FONT_COMBO_IDS]);
    expect(FONT_COMBOS.map((combo) => combo.name)).toEqual([
      'Moniki',
      'Klassisch',
      'Editorial',
      'Source',
      'Buch',
      'Zeitung',
      'Kräftig',
      'Plakativ',
      'Feierlich',
      'Technisch',
    ]);
    // Screen renderVals(): only Plakativ and Feierlich write headings uppercase.
    expect(FONT_COMBOS.filter((c) => c.uppercaseHeadings).map((c) => c.id)).toEqual([
      'plakativ',
      'feierlich',
    ]);
    expect(Object.fromEntries(FONT_COMBOS.map((c) => [c.id, c.headingWeight]))).toEqual({
      moniki: 700,
      klassisch: 700,
      editorial: 700,
      source: 600,
      buch: 700,
      zeitung: 700,
      kraeftig: 600,
      plakativ: 400,
      feierlich: 700,
      technisch: 700,
    });
  });
});

describe('applyFontCombo (content scope, card E3)', () => {
  it('sets the four --content-* variables on <html> and loads only its own faces', async () => {
    for (const name of [
      '--content-font-heading',
      '--content-font-body',
      '--content-heading-weight',
      '--content-heading-transform',
    ]) {
      document.documentElement.style.removeProperty(name);
    }
    const before = loadedCss.length;

    applyFontCombo('plakativ');

    expect(htmlVar('--content-font-heading')).toBe("'Bebas Neue', sans-serif");
    expect(htmlVar('--content-font-body')).toBe("'Montserrat', sans-serif");
    expect(htmlVar('--content-heading-weight')).toBe('400');
    expect(htmlVar('--content-heading-transform')).toBe('uppercase');
    // The UI font never follows the combination: no root-level override of
    // the old app-wide variables (they no longer exist at all).
    for (const name of [
      '--font-heading',
      '--font-body',
      '--heading-weight',
      '--heading-transform',
    ]) {
      expect(htmlVar(name)).toBe('');
    }
    await waitFor(() => {
      expect(loadedCss.slice(before)).toEqual(['bebas-neue/400', 'montserrat/400']);
    });
  });

  it('leaves unknown ids (custom combinations) untouched', async () => {
    const before = loadedCss.length;

    applyFontCombo('custom:some-family');

    expect(htmlVar('--content-font-heading')).toBe("'Bebas Neue', sans-serif");
    await Promise.resolve();
    expect(loadedCss.slice(before)).toEqual([]);
  });
});

describe('fonts page (Fonts.dc.html, upper part)', () => {
  it('shows ten tiles plus preview; a click sets the variables, saves fontCombo and follows the pressed state', async () => {
    const fetchMock = renderSettings('/settings/fonts', {
      ...USER_BASE,
      'PUT /api/me/preferences': { body: prefsLayer('zeitung') },
    });

    await screen.findByRole('heading', { level: 1, name: 'Fonts' });
    expect(document.querySelector('main.settings-main--fonts')).not.toBeNull();
    expect(
      screen.getByText(
        'Heading and body as one combination. Code stays in JetBrains Mono. Moniki serves every font itself.',
      ),
    ).toBeTruthy();

    // The stored effective value is pressed; the preview shows that combination.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Moniki/ }).getAttribute('aria-pressed')).toBe(
        'true',
      );
    });
    expect(screen.getByRole('button', { name: /Zeitung/ }).getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(screen.getByText('Preview · Moniki')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Getting started' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 3, name: 'First steps' })).toBeTruthy();
    expect(
      screen.getByText(
        'This paragraph shows how body text looks when you read a little longer passage of it.',
      ),
    ).toBeTruthy();
    // Neutral specimen (card E3): list, table and inline code — and no
    // product, company or technology name anywhere in the specimen text.
    const specimen = screen.getByTestId('font-preview-list').textContent ?? '';
    expect(specimen).toContain('Write the first page');
    expect(specimen).toContain('Add headings, lists and tables');
    expect(specimen).toContain('Share the result');
    const table = screen.getByTestId('font-preview-table').textContent ?? '';
    expect(table).toContain('Item');
    expect(table).toContain('Stays compact');
    const codeLine = screen.getByTestId('font-preview-code-line');
    expect(codeLine.querySelector('code')?.textContent).toBe('note = true');
    const previewText = [
      screen.getByRole('heading', { level: 2, name: 'Getting started' }).textContent,
      screen.getByRole('heading', { level: 3, name: 'First steps' }).textContent,
      specimen,
      table,
      codeLine.textContent,
    ].join(' ');
    for (const banned of ['Moniki', 'Unraid', 'PostgreSQL']) {
      expect(previewText.includes(banned), `specimen contains ${banned}`).toBe(false);
    }

    // Thumbnails show the real faces, so the open picker loads all ten
    // combinations: the 14 @fontsource sheets plus the Cooper Hewitt sheet
    // (every file exactly once — dynamic imports never double-load).
    await waitFor(() => {
      expect(new Set(loadedCss).size).toBe(15);
      expect(new Set(loadedCss).size).toBe(loadedCss.length);
    });

    fireEvent.click(screen.getByRole('button', { name: /Zeitung/ }));

    // Applied synchronously on <html> (content variables) and saved through
    // preferences.update.
    expect(htmlVar('--content-font-heading')).toBe("'Merriweather', serif");
    expect(htmlVar('--content-font-body')).toBe("'Merriweather', serif");
    expect(htmlVar('--content-heading-weight')).toBe('700');
    expect(htmlVar('--content-heading-transform')).toBe('none');
    await waitFor(() => {
      expect(putBodies(fetchMock, '/api/me/preferences')).toEqual([{ fontCombo: 'zeitung' }]);
    });
    // The preview card and the pressed tile follow the clicked combination.
    expect(screen.getByText('Preview · Zeitung')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Zeitung/ }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(screen.getByRole('button', { name: /Moniki/ }).getAttribute('aria-pressed')).toBe(
      'false',
    );
    const h2 = screen.getByRole('heading', { level: 2, name: 'Getting started' });
    // jsdom normalizes the quotes when it re-parses the inline style.
    expect((h2 as HTMLElement).style.fontFamily).toBe('Merriweather, serif');
  });
});

describe('tenant defaults page (defaultFontCombo)', () => {
  it('marks the stored default font and saves a new one via tenantSettings', async () => {
    const fetchMock = renderSettings('/settings/defaults', {
      'GET /api/auth/me': { body: me('admin') },
      'GET /api/me/preferences': { body: prefsLayer('moniki') },
      'GET /api/tenant/settings': {
        body: { settings: { defaultTheme: 'fjord', defaultFontCombo: 'editorial' } },
      },
      'PUT /api/tenant/settings': {
        body: { settings: { defaultTheme: 'fjord', defaultFontCombo: 'plakativ' } },
      },
    });

    await screen.findByRole('heading', { level: 1, name: 'Default for the tenant' });
    expect(screen.getByRole('heading', { level: 2, name: 'Font' })).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Editorial/ }).getAttribute('aria-pressed')).toBe(
        'true',
      );
    });

    fireEvent.click(screen.getByRole('button', { name: /Plakativ/ }));
    await waitFor(() => {
      expect(putBodies(fetchMock, '/api/tenant/settings')).toEqual([
        { defaultFontCombo: 'plakativ' },
      ]);
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Plakativ/ }).getAttribute('aria-pressed')).toBe(
        'true',
      );
    });
    expect(screen.getByRole('button', { name: /Editorial/ }).getAttribute('aria-pressed')).toBe(
      'false',
    );
  });
});

describe('custom combination cards (Fonts.dc.html lower part, card U10)', () => {
  const customFont = {
    id: 'cf-1',
    name: 'Fraunces / Work Sans',
    shared: false,
    mine: true,
    headingFamily: 'moniki-custom-cf-1-heading',
    bodyFamily: 'moniki-custom-cf-1-body',
    codeFamily: null,
    headingFile: 'heading-400-latin.woff2',
    bodyFile: 'body-400-latin.woff2',
    codeFile: null,
    createdAt: 1700000000000,
    files: [
      {
        name: 'heading-400-latin.woff2',
        role: 'heading',
        family: 'moniki-custom-cf-1-heading',
        originalFamily: 'Fraunces',
        weight: '400',
        style: 'normal',
        subset: 'latin',
        unicodeRange: 'U+0000-00FF',
        mime: 'font/woff2',
        format: 'woff2',
        size: 10,
        url: '/api/fonts/cf-1/heading-400-latin.woff2',
      },
      {
        name: 'heading-700-latin.woff2',
        role: 'heading',
        family: 'moniki-custom-cf-1-heading',
        originalFamily: 'Fraunces',
        weight: '700',
        style: 'normal',
        subset: 'latin',
        unicodeRange: 'U+0000-00FF',
        mime: 'font/woff2',
        format: 'woff2',
        size: 10,
        url: '/api/fonts/cf-1/heading-700-latin.woff2',
      },
      {
        name: 'body-400-latin.woff2',
        role: 'body',
        family: 'moniki-custom-cf-1-body',
        originalFamily: 'Work Sans',
        weight: '400',
        style: 'normal',
        subset: 'latin',
        unicodeRange: 'U+0000-00FF',
        mime: 'font/woff2',
        format: 'woff2',
        size: 10,
        url: '/api/fonts/cf-1/body-400-latin.woff2',
      },
    ],
  };

  /** The font list as a getter, so the invalidation refetch after a
   * successful create/import sees the new combination. */
  const dynamicList = (imported: { current: boolean }) => ({
    get body() {
      return { fonts: imported.current ? [customFont] : [] };
    },
  });

  function fileInputs(): HTMLInputElement[] {
    return Array.from(
      document.querySelectorAll<HTMLInputElement>('.font-file-button input[type="file"]'),
    );
  }

  it('renders both cards per the screen copy', async () => {
    renderSettings('/settings/fonts', {
      ...USER_BASE,
      'GET /api/fonts': { body: { fonts: [] } },
    });
    await screen.findByRole('heading', { level: 1, name: 'Fonts' });
    expect(screen.getByText('Custom combination')).toBeTruthy();
    expect(screen.getByText('Upload files')).toBeTruthy();
    expect(screen.getByText('From Google Fonts')).toBeTruthy();
    // 'Heading' appears twice on the screen: the upload row and the Google field.
    expect(screen.getAllByText('Heading')).toHaveLength(2);
    expect(screen.getAllByText('Choose file')).toHaveLength(3);
    expect(screen.getByText('I have the right to embed these fonts on the web.')).toBeTruthy();
    const loadButton = screen.getByRole('button', { name: 'Load and save' });
    expect((loadButton as HTMLButtonElement).disabled).toBe(true);
    expect(
      screen.getByText('The server loads the files once and serves them itself.'),
    ).toBeTruthy();
  });

  it('imports from Google Fonts and the new combination appears as a tile', async () => {
    const imported = { current: false };
    const fetchMock = renderSettings('/settings/fonts', {
      ...USER_BASE,
      'GET /api/fonts': dynamicList(imported),
      'GET /api/fonts/css/cf-1': { body: { css: '@font-face { font-family: x; }' } },
      'POST /api/fonts/google': {
        get body() {
          imported.current = true;
          return customFont;
        },
      },
    });
    await screen.findByRole('heading', { level: 1, name: 'Fonts' });
    expect(screen.queryByRole('button', { name: /Fraunces/ })).toBeNull();

    fireEvent.change(screen.getByLabelText('Heading'), { target: { value: 'Fraunces' } });
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Work Sans' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load and save' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (entry) =>
          String(entry[0]) === '/api/fonts/google' && (entry[1] as RequestInit).method === 'POST',
      );
      expect(call).toBeDefined();
      expect(
        JSON.parse(
          String(
            (
              fetchMock.mock.calls.find(
                (e) => String(e[0]) === '/api/fonts/google',
              )?.[1] as RequestInit
            ).body,
          ),
        ),
      ).toEqual({
        headingFamily: 'Fraunces',
        bodyFamily: 'Work Sans',
      });
    });
    // The invalidation refetch brings the tile — it can be selected.
    await screen.findByRole('button', { name: /Fraunces/ });
  });

  it('uploads files only with the rights confirmation and then offers the tile', async () => {
    const imported = { current: false };
    const fetchMock = renderSettings('/settings/fonts', {
      ...USER_BASE,
      'GET /api/fonts': dynamicList(imported),
      'GET /api/fonts/css/cf-1': { body: { css: '@font-face { font-family: x; }' } },
      'POST /api/fonts': {
        get body() {
          imported.current = true;
          return customFont;
        },
      },
    });
    await screen.findByRole('heading', { level: 1, name: 'Fonts' });

    const inputs = fileInputs();
    expect(inputs).toHaveLength(3);
    fireEvent.change(inputs[0]!, { target: { files: [new File(['aaa'], 'Heading.woff2')] } });
    fireEvent.change(inputs[1]!, { target: { files: [new File(['bbb'], 'Body.woff2')] } });

    // The submit button appears with the files but stays disabled while the
    // rights checkbox is untouched; ticking it enables the upload.
    const submit = await screen.findByRole('button', { name: 'Upload' });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(submit);

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (entry) => String(entry[0]) === '/api/fonts' && (entry[1] as RequestInit).method === 'POST',
      );
      expect(call).toBeDefined();
      const form = (call![1] as RequestInit).body as FormData;
      expect(form.get('rightsConfirmed')).toBe('true');
      expect((form.get('heading') as File).name).toBe('Heading.woff2');
      expect((form.get('body') as File).name).toBe('Body.woff2');
      expect(form.get('code')).toBeNull();
    });
    await screen.findByRole('button', { name: /Fraunces/ });
  });

  it('selecting a custom tile loads its css and saves custom:<id>', async () => {
    const fetchMock = renderSettings('/settings/fonts', {
      ...USER_BASE,
      'GET /api/fonts': { body: { fonts: [customFont] } },
      'GET /api/fonts/css/cf-1': { body: { css: '@font-face { font-family: x; }' } },
      'PUT /api/me/preferences': { body: prefsLayer('custom:cf-1') },
    });
    const tile = await screen.findByRole('button', { name: /Fraunces/ });
    expect(tile.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(tile);
    await waitFor(() => {
      expect(putBodies(fetchMock, '/api/me/preferences')).toEqual([{ fontCombo: 'custom:cf-1' }]);
    });
    // Faces resolve first, then the variables land on <html>.
    await waitFor(() => {
      expect(htmlVar('--content-font-heading')).toBe("'moniki-custom-cf-1-heading'");
    });
    expect(htmlVar('--content-font-body')).toBe("'moniki-custom-cf-1-body'");
    expect(htmlVar('--content-heading-weight')).toBe('700');
    expect(tile.getAttribute('aria-pressed')).toBe('true');
    // The css came from this instance — a <style> element, no Google request.
    expect(document.querySelector('style[data-custom-font="cf-1"]')).not.toBeNull();
    expect(fetchMock.mock.calls.some((entry) => String(entry[0]).includes('googleapis'))).toBe(
      false,
    );
  });
});

/**
 * CSS contract (card E3): the combination picture may only be consumed
 * inside the page content scope. The test parses the shipped stylesheets
 * rather than trusting comments — every rule that reads a --content-*
 * variable must sit in a content-scope selector, and the removed app-wide
 * font variables must never come back. (The cascade itself is proven by
 * the Chromium e2e in tests/e2e/fonts-e3.test.ts.)
 */
const STYLES_DIR = join(process.cwd(), 'src', 'web', 'styles');

function cssRules(file: string): { selector: string; body: string }[] {
  const raw = readFileSync(join(STYLES_DIR, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: { selector: string; body: string }[] = [];
  for (const match of raw.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    rules.push({
      selector: (match[1] ?? '').trim().replace(/\s+/g, ' '),
      body: match[2] ?? '',
    });
  }
  return rules;
}

describe('content scope contract (card E3)', () => {
  const CONTENT_SCOPES = ['.page-content', '.page-read__title', '.page-title-input'];
  const cssFiles = readdirSync(STYLES_DIR).filter((name) => name.endsWith('.css'));

  it('the --content-* variables are consumed only on the page content container', () => {
    let consumers = 0;
    for (const file of cssFiles) {
      for (const rule of cssRules(file)) {
        if (!rule.body.includes('var(--content-')) {
          continue;
        }
        consumers += 1;
        const scoped = CONTENT_SCOPES.some((scope) => rule.selector.includes(scope));
        expect(scoped, `${file}: ${rule.selector} must not consume --content-*`).toBe(true);
      }
    }
    expect(consumers).toBeGreaterThan(0);
  });

  it('the removed app-wide font variables never appear in any stylesheet', () => {
    const banned = ['--font-heading', '--font-body', '--heading-weight', '--heading-transform'];
    for (const file of cssFiles) {
      const raw = readFileSync(join(STYLES_DIR, file), 'utf8');
      for (const token of banned) {
        expect(raw.includes(token), `${file} still mentions ${token}`).toBe(false);
      }
    }
  });

  it('tokens.css keeps the content defaults on Inter and the UI base is fixed', () => {
    const root = cssRules('tokens.css').find((rule) => rule.selector === ':root');
    expect(root?.body).toContain('--content-font-heading: var(--font-sans)');
    expect(root?.body).toContain('--content-font-body: var(--font-sans)');
    const base = cssRules('base.css');
    const body = base.find((rule) => rule.selector === 'body');
    expect(body?.body).toContain('font-family: var(--font-sans)');
    const headings = base.find((rule) => rule.selector.replace(/,\s*/g, ',').endsWith('h6'));
    expect(headings?.body).toContain('font-family: var(--font-sans)');
    expect(headings?.body).toContain('font-weight: 700');
    expect(headings?.body).not.toContain('text-transform');
  });
});
