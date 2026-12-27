// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/web/App';
import { buildHelpBundle, searchHelp, slugify } from '../../src/web/help/help-content';
import { ThemeProvider } from '../../src/web/theme';
import { installCleanup, mockFetch, renderWithProviders, scrolledIntoView } from './helpers';

/**
 * Card E4 component tests: the table of contents, the search within the
 * help, the language switch (`?lang=`), deep links to a section and the
 * `?` shortcut outside and inside text fields.
 */

const PREFS = { preferences: {}, tenantSettings: {}, effective: {} };

function renderHelp(path: string) {
  mockFetch({
    'GET /api/auth/me': {
      body: {
        user: { id: 'u1', name: 'Ada', email: 'ada@example.com', isInstanceAdmin: false },
        tenant: { key: 'demo', name: 'Demo', role: 'user' },
        tenants: [{ key: 'demo', name: 'Demo', role: 'user' }],
      },
    },
    'GET /api/me/preferences': { body: PREFS },
  });
  return renderWithProviders(
    <ThemeProvider>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
        <RouteProbe />
      </MemoryRouter>
    </ThemeProvider>,
  );
}

function RouteProbe() {
  const location = useLocation();
  return <div data-testid="route">{`${location.pathname}${location.search}${location.hash}`}</div>;
}

function route(): string {
  return document.querySelector('[data-testid="route"]')?.textContent ?? '';
}

installCleanup();

describe('help content module', () => {
  it('slugifies headings including accents', () => {
    expect(slugify('Getting started')).toBe('getting-started');
    expect(slugify('Erste Schritte')).toBe('erste-schritte');
    expect(slugify('Écrire des pages')).toBe('ecrire-des-pages');
  });

  it('unknown languages fall back to the English core bundle', () => {
    expect(buildHelpBundle('it').language).toBe('en');
    expect(buildHelpBundle('de').language).toBe('de');
    expect(buildHelpBundle('de').docs[0]?.title).toBe('Erste Schritte');
  });

  it('search finds a section by body word and nothing for noise', () => {
    const bundle = buildHelpBundle('en');
    const hits = searchHelp(bundle, 'BPMN');
    expect(hits.some((entry) => entry.title === 'Process diagrams with BPMN')).toBe(true);
    expect(searchHelp(bundle, 'zzzqqq')).toEqual([]);
  });
});

describe('help page', () => {
  it('renders the table of contents and the bundled topics', async () => {
    renderHelp('/help');
    expect(await screen.findByRole('heading', { level: 1, name: 'Getting started' })).toBeTruthy();
    const toc = screen.getByRole('navigation', { name: 'Help topics' });
    expect(toc.textContent).toContain('Block types');
    expect(toc.textContent).not.toContain('Sicherung'); // must not leak German
    expect(document.querySelectorAll('.help-doc').length).toBe(11);
  });

  it('search narrows the table of contents and reports empty results', async () => {
    renderHelp('/help');
    const box = await screen.findByRole('searchbox');
    fireEvent.change(box, { target: { value: 'BPMN' } });
    const results = await screen.findByRole('navigation', { name: 'Search results' });
    expect(results.textContent).toContain('Process diagrams with BPMN');
    fireEvent.change(box, { target: { value: 'zzzqqq' } });
    expect(await screen.findByText('Nothing found in the help.')).toBeTruthy();
  });

  it('the language switch renders the add-on texts via ?lang=', async () => {
    renderHelp('/help?lang=de');
    expect(await screen.findByRole('heading', { level: 1, name: 'Erste Schritte' })).toBeTruthy();
    // The navigation chrome keeps the UI language (en here); the bundled
    // help texts themselves are the add-on language.
    expect(document.querySelector('.help-toc')?.textContent).toContain('Blocktypen');
  });

  it('a #anchor deep link reaches its heading and marks the entry active', async () => {
    renderHelp('/help#block-types');
    await waitFor(() => {
      expect(scrolledIntoView.some((el) => el.id === 'block-types')).toBe(true);
    });
    const active = document.querySelector('.help-toc__item.is-active');
    expect(active?.getAttribute('href')).toBe('#block-types');
    expect(route()).toBe('/help#block-types');
  });
});

describe('the ? shortcut', () => {
  function pressKey(target: EventTarget) {
    target.dispatchEvent(new window.KeyboardEvent('keydown', { key: '?', bubbles: true }));
  }

  function renderPicker() {
    mockFetch({
      'GET /api/auth/me': {
        body: {
          user: { id: 'u1', name: 'Ada', email: 'ada@example.com', isInstanceAdmin: false },
          // A selected tenant keeps /help inside RequireAuth's rules.
          tenant: { key: 'demo', name: 'Demo', role: 'user' },
          tenants: [{ key: 'demo', name: 'Demo', role: 'user' }],
        },
      },
      'GET /api/me/preferences': { body: PREFS },
    });
    return renderWithProviders(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/select-tenant']}>
          <AppRoutes />
          <RouteProbe />
        </MemoryRouter>
      </ThemeProvider>,
    );
  }

  it('opens the help when pressed outside any text field', async () => {
    renderPicker();
    // The picker heading proves `auth.me` resolved — the shortcut is armed.
    await screen.findByRole('heading', { name: 'Select a tenant' });
    pressKey(document.body);
    await waitFor(() => {
      expect(route()).toBe('/help');
    });
    // Rendering eleven TipTap documents takes a moment in jsdom.
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Getting started' }, { timeout: 5000 }),
    ).toBeTruthy();
  });

  it('stays put while the caret sits in a text field', async () => {
    renderPicker();
    await screen.findByRole('heading', { name: 'Select a tenant' });
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    pressKey(input);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(route()).toBe('/select-tenant');
    input.remove();
  });
});
