// @vitest-environment jsdom
import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { AppRoutes } from '../../src/web/App';
import { ThemeProvider } from '../../src/web/theme';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

/**
 * Card U9 test duty: outside the font picker only the ACTIVE combination's
 * @font-face CSS is imported — never all ten. The stubs record every CSS
 * module that a dynamic import actually resolved.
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

const USER = {
  user: { id: 'u1', name: 'Ada', email: 'ada@example.com', isInstanceAdmin: false },
  tenant: { key: 'demo', name: 'Demo', role: 'user' },
  tenants: [{ key: 'demo', name: 'Demo', role: 'user' }],
};

function renderAppearance(fontCombo: string) {
  mockFetch({
    'GET /api/auth/me': { body: USER },
    'GET /api/me/preferences': {
      body: {
        preferences: {},
        tenantSettings: {},
        effective: {
          theme: 'monikihell',
          followSystem: false,
          lightTheme: 'monikihell',
          darkTheme: 'moniki',
          fontCombo,
        },
      },
    },
  });
  renderWithProviders(
    <ThemeProvider>
      <MemoryRouter initialEntries={['/settings/appearance']}>
        <AppRoutes />
      </MemoryRouter>
    </ThemeProvider>,
  );
}

installCleanup();

describe('app-wide font sync', () => {
  it('on a page without the picker, only the active combination Lora loads', async () => {
    renderAppearance('buch');

    await screen.findByRole('heading', { level: 1, name: 'Appearance' });
    await waitFor(() => {
      expect(loadedCss).toEqual(['lora/700', 'lora/400']);
    });
    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue('--content-font-heading')).toBe(
        "'Lora', serif",
      );
    });
  });

  it('the self-hosted Technisch combination loads exactly the Cooper Hewitt sheet', async () => {
    const before = loadedCss.length;
    renderAppearance('technisch');

    await screen.findByRole('heading', { level: 1, name: 'Appearance' });
    await waitFor(() => {
      expect(loadedCss.slice(before)).toEqual(['cooper-hewitt']);
    });
    expect(document.documentElement.style.getPropertyValue('--content-font-body')).toBe(
      "'Cooper Hewitt', sans-serif",
    );
  });
});
