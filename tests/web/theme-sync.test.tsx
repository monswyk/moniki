// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App } from '../../src/web/App';
import { STORAGE_KEYS } from '../../src/web/storage';
import { ThemeProvider, useTheme } from '../../src/web/theme';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

/**
 * Card U3 web wiring: `ThemeProvider` loads the effective preferences after
 * login, applies them via the U2 mechanism, and every user change goes
 * through `preferences.update` (PUT /api/me/preferences). localStorage stays
 * the offline copy and the next load's first paint.
 */

const EFFECTIVE = {
  theme: 'kupfer',
  followSystem: false,
  lightTheme: 'sand',
  darkTheme: 'kupfer',
  fontCombo: 'moniki',
};

const ME = {
  user: { id: 'u1', name: 'Ada', email: 'ada@example.com' },
  tenant: { id: 't1', key: 'demo', name: 'Demo', role: 'user' },
  tenants: [{ id: 't1', key: 'demo', name: 'Demo', role: 'user' }],
};

function Consumer() {
  const { theme, toggleTheme } = useTheme();
  return (
    <div>
      <span data-testid="theme">{theme}</span>
      <button type="button" onClick={toggleTheme}>
        Toggle
      </button>
    </div>
  );
}

function signedInFetch() {
  return mockFetch({
    'GET /api/auth/me': { status: 200, body: ME },
    'GET /api/me/preferences': {
      status: 200,
      body: { preferences: {}, tenantSettings: {}, effective: EFFECTIVE },
    },
    'PUT /api/me/preferences': {
      status: 200,
      body: { preferences: {}, tenantSettings: {}, effective: EFFECTIVE },
    },
  });
}

// installCleanup registers the shared teardown (RTL cleanup, storage, DOM)
// once for this file.
installCleanup();

describe('ThemeProvider (server-synchronised theme)', () => {
  it('applies the effective preferences from the server after login', async () => {
    signedInFetch();
    renderWithProviders(
      <ThemeProvider>
        <Consumer />
      </ThemeProvider>,
    );

    // localStorage was empty → the built-in default paints first…
    expect(document.documentElement.dataset.theme).toBe('monikihell');
    // …and the server answer replaces it.
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('kupfer');
    });
    expect((await screen.findByTestId('theme')).textContent).toBe('kupfer');
    // The applied choice set is mirrored to localStorage for the next paint.
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEYS.theme) ?? '{}')).toEqual({
      mode: 'manual',
      theme: 'kupfer',
      lightTheme: 'sand',
      darkTheme: 'kupfer',
    });
  });

  it('writes user changes through preferences.update', async () => {
    const fetchMock = signedInFetch();
    renderWithProviders(
      <ThemeProvider>
        <Consumer />
      </ThemeProvider>,
    );
    await screen.findByTestId('theme');
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('kupfer');
    });

    // Active theme is dark (kupfer) → the toggle switches to the dark/light
    // pair's light theme (sand) in manual mode.
    fireEvent.click(screen.getByRole('button', { name: 'Toggle' }));

    await waitFor(() => {
      const put = fetchMock.mock.calls.find(
        (c) => ((c[1] as RequestInit | undefined)?.method ?? 'GET') === 'PUT',
      );
      expect(put).toBeDefined();
    });
    const putCall = fetchMock.mock.calls.find(
      (c) => ((c[1] as RequestInit | undefined)?.method ?? 'GET') === 'PUT',
    )!;
    const path = String(putCall[0]);
    const init = putCall[1] as RequestInit;
    expect(path).toBe('/api/me/preferences');
    expect(JSON.parse(String(init.body))).toEqual({
      theme: 'sand',
      followSystem: false,
      lightTheme: 'sand',
      darkTheme: 'kupfer',
    });
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('sand');
    });
  });

  it('does not call the preferences endpoints while signed out', async () => {
    const fetchMock = mockFetch({
      'GET /api/auth/me': { status: 401, body: { error: { code: 'unauthorized', message: 'no' } } },
      'GET /api/me/preferences': { status: 200, body: {} },
      'PUT /api/me/preferences': { status: 200, body: {} },
    });
    renderWithProviders(
      <ThemeProvider>
        <App />
      </ThemeProvider>,
    );

    // The login form renders (h2 heading since the U5 split layout) with the
    // local (default) theme and no preference traffic happens.
    await screen.findByRole('heading', { level: 2, name: 'Sign in' });
    expect(document.documentElement.dataset.theme).toBe('monikihell');
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/api/me/preferences'))).toBe(
      false,
    );
  });
});
