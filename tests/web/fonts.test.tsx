// @vitest-environment jsdom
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

describe('applyFontCombo', () => {
  it('sets the four CSS variables on <html> and loads only its own faces', async () => {
    for (const name of [
      '--font-heading',
      '--font-body',
      '--heading-weight',
      '--heading-transform',
    ]) {
      document.documentElement.style.removeProperty(name);
    }
    const before = loadedCss.length;

    applyFontCombo('plakativ');

    expect(htmlVar('--font-heading')).toBe("'Bebas Neue', sans-serif");
    expect(htmlVar('--font-body')).toBe("'Montserrat', sans-serif");
    expect(htmlVar('--heading-weight')).toBe('400');
    expect(htmlVar('--heading-transform')).toBe('uppercase');
    await waitFor(() => {
      expect(loadedCss.slice(before)).toEqual(['bebas-neue/400', 'montserrat/400']);
    });
  });

  it('leaves unknown ids (custom combinations) untouched', async () => {
    const before = loadedCss.length;

    applyFontCombo('custom:some-family');

    expect(htmlVar('--font-heading')).toBe("'Bebas Neue', sans-serif");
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
    expect(screen.getByRole('heading', { level: 2, name: 'Deployment on Unraid' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 3, name: 'First start' })).toBeTruthy();
    expect(
      screen.getByText(
        'Moniki runs as a single container. The database sits on an existing PostgreSQL server; Moniki creates it itself on first start.',
      ),
    ).toBeTruthy();
    expect(
      screen.getByText('The log shows the migrations and the first admin that was created.'),
    ).toBeTruthy();

    // Thumbnails show the real faces, so the open picker loads all ten
    // combinations: the 14 @fontsource sheets plus the Cooper Hewitt sheet
    // (every file exactly once — dynamic imports never double-load).
    await waitFor(() => {
      expect(new Set(loadedCss).size).toBe(15);
      expect(new Set(loadedCss).size).toBe(loadedCss.length);
    });

    fireEvent.click(screen.getByRole('button', { name: /Zeitung/ }));

    // Applied synchronously on <html> and saved through preferences.update.
    expect(htmlVar('--font-heading')).toBe("'Merriweather', serif");
    expect(htmlVar('--font-body')).toBe("'Merriweather', serif");
    expect(htmlVar('--heading-weight')).toBe('700');
    expect(htmlVar('--heading-transform')).toBe('none');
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
    const h2 = screen.getByRole('heading', { level: 2, name: 'Deployment on Unraid' });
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
