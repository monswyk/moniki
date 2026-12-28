// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { Mock } from 'vitest';
import { describe, expect, it } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router';
import { AppRoutes } from '../../src/web/App';
import { STORAGE_KEYS } from '../../src/web/storage';
import { ThemeProvider } from '../../src/web/theme';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

/**
 * Card U8: the settings menu (role-gated groups), the appearance page
 * (tiles write through preferences.update and paint immediately; with
 * follow system on a dark tile sets darkTheme and a light tile sets
 * lightTheme) and the tenant default page (tenantSettings).
 */

function me(role: 'admin' | 'user', isInstanceAdmin: boolean) {
  const tenant = { key: 'demo', name: 'Demo', role };
  return {
    user: { id: 'u1', name: 'Ada', email: 'ada@example.com', isInstanceAdmin },
    tenant,
    tenants: [tenant],
  };
}

const MANUAL = {
  theme: 'sand',
  followSystem: false,
  lightTheme: 'sand',
  darkTheme: 'kupfer',
  fontCombo: 'moniki',
};

const SYSTEM = {
  theme: 'monikihell',
  followSystem: true,
  lightTheme: 'monikihell',
  darkTheme: 'fjord',
  fontCombo: 'moniki',
};

const preferencesLayer = (effective: typeof MANUAL) => ({
  preferences: {},
  tenantSettings: {},
  effective,
});

function renderSettings(
  path: string,
  responses: Record<string, { status?: number; body: unknown }>,
) {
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

function baseResponses(user: unknown, effective: typeof MANUAL) {
  return {
    'GET /api/auth/me': { body: user },
    'GET /api/me/preferences': { body: preferencesLayer(effective) },
    'PUT /api/me/preferences': { body: preferencesLayer(effective) },
  };
}

function putBodies(fetchMock: Mock): unknown[] {
  return fetchMock.mock.calls
    .filter((call) => (call[1] as RequestInit | undefined)?.method === 'PUT')
    .map((call) => JSON.parse(String((call[1] as RequestInit).body)));
}

/** The provider mirrors every applied preference set to localStorage, so
 * the stored SYSTEM pair proves the server answer has been applied before
 * the test clicks (no race against the first paint). */
async function waitForAppliedPair(): Promise<void> {
  await waitFor(() => {
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEYS.theme) ?? 'null')).toEqual({
      mode: 'system',
      theme: 'monikihell',
      lightTheme: 'monikihell',
      darkTheme: 'fjord',
    });
  });
}

// installCleanup registers the shared teardown (RTL cleanup, storage, DOM)
// once for this file.
installCleanup();

describe('settings menu (role gating per Themes.dc.html/Tenants.dc.html)', () => {
  it('shows a normal user only the personal group', async () => {
    renderSettings('/settings/appearance', baseResponses(me('user', false), MANUAL));

    await screen.findByRole('link', { name: 'Appearance' });
    expect(screen.getByRole('link', { name: 'My account' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Fonts' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Language' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'MCP and API' })).toBeTruthy();
    // MANDANT and INSTANZ are hidden entirely — labels and entries alike.
    expect(screen.queryByText('Tenant')).toBeNull();
    expect(screen.queryByText('Users and groups')).toBeNull();
    expect(screen.queryByText('Default theme and font')).toBeNull();
    expect(screen.queryByText('Instance')).toBeNull();
    expect(screen.queryByText('Tenants')).toBeNull();
  });

  it('shows tenant admins the MANDANT group but not INSTANZ', async () => {
    renderSettings('/settings/appearance', baseResponses(me('admin', false), MANUAL));

    await screen.findByRole('link', { name: 'Users and groups' });
    expect(screen.getByText('Tenant')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Default theme and font' })).toBeTruthy();
    expect(screen.queryByText('Instance')).toBeNull();
    expect(screen.queryByText('Tenants')).toBeNull();
  });

  it('shows instance admins the INSTANZ group', async () => {
    renderSettings('/settings/appearance', baseResponses(me('user', true), MANUAL));

    await screen.findByRole('link', { name: 'Tenants' });
    expect(screen.getByText('Instance')).toBeTruthy();
    expect(screen.queryByText('Default theme and font')).toBeNull();
  });

  it('lands on the appearance page and marks the active menu entry', async () => {
    renderSettings('/settings', baseResponses(me('user', false), MANUAL));

    await screen.findByRole('heading', { level: 1, name: 'Appearance' });
    const active = screen.getByRole('link', { name: 'Appearance' });
    expect(active.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('.settings-nav__item.is-active')).toBe(active);
  });

  it('renders the account page and nothing for a route that has no page', async () => {
    // Card E2 built the account page; the wildcard below it still renders
    // nothing for paths without a page component.
    renderSettings('/settings/account', baseResponses(me('user', false), MANUAL));

    await screen.findByRole('link', { name: 'Appearance' });
    expect(await screen.findByRole('heading', { level: 1, name: 'My account' })).toBeTruthy();

    cleanup();
    renderSettings('/settings/voice', baseResponses(me('user', false), MANUAL));
    await screen.findByRole('link', { name: 'Appearance' });
    expect(document.querySelector('.settings-main')?.textContent).toBe('');
  });
});

describe('appearance page (themes, follow system)', () => {
  it('clicking a tile calls preferences.update with the theme id and sets data-theme', async () => {
    const fetchMock = renderSettings(
      '/settings/appearance',
      baseResponses(me('user', false), MANUAL),
    );
    // The server preferences are applied first: sand is painted and pressed.
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('sand');
    });
    expect(screen.getByRole('button', { name: 'Kupfer' }).getAttribute('aria-pressed')).toBe(
      'false',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Kupfer' }));

    await waitFor(() => {
      expect(putBodies(fetchMock)).toEqual([
        { theme: 'kupfer', followSystem: false, lightTheme: 'sand', darkTheme: 'kupfer' },
      ]);
    });
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('kupfer');
    });
    expect(screen.getByRole('button', { name: 'Kupfer' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(screen.getByRole('button', { name: 'Sand' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('with follow system on, a dark tile sets darkTheme and a light tile sets lightTheme', async () => {
    const fetchMock = renderSettings(
      '/settings/appearance',
      baseResponses(me('user', false), SYSTEM),
    );
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('monikihell');
    });
    const follow = await screen.findByRole('checkbox', { name: 'Follow system' });
    await waitForAppliedPair();
    expect((follow as HTMLInputElement).checked).toBe(true);
    // The explanation text of the screen sits under the checkbox.
    expect(
      screen.getByText(
        'Light and dark switch with the operating system, each with the last chosen light and dark theme.',
      ),
    ).toBeTruthy();

    // jsdom reports a light OS: the dark click only defines the dark half
    // of the pair, so the picture stays light while the PUT carries the id.
    fireEvent.click(screen.getByRole('button', { name: 'Mitternacht' }));
    await waitFor(() => {
      expect(putBodies(fetchMock)).toEqual([
        {
          theme: 'mitternacht',
          followSystem: true,
          lightTheme: 'monikihell',
          darkTheme: 'mitternacht',
        },
      ]);
    });
    expect(document.documentElement.dataset.theme).toBe('monikihell');
    expect((follow as HTMLInputElement).checked).toBe(true);

    // A light click updates the light half — and with a light OS that is
    // exactly what is painted, so it applies immediately.
    fireEvent.click(screen.getByRole('button', { name: 'Salbei' }));
    await waitFor(() => {
      expect(putBodies(fetchMock)).toHaveLength(2);
    });
    expect(putBodies(fetchMock)[1]).toEqual({
      theme: 'salbei',
      followSystem: true,
      lightTheme: 'salbei',
      darkTheme: 'mitternacht',
    });
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('salbei');
    });
  });

  it('toggling the checkbox saves followSystem', async () => {
    const fetchMock = renderSettings(
      '/settings/appearance',
      baseResponses(me('user', false), SYSTEM),
    );
    const follow = await screen.findByRole('checkbox', { name: 'Follow system' });
    await waitForAppliedPair();

    fireEvent.click(follow);
    await waitFor(() => {
      expect(putBodies(fetchMock)).toEqual([
        { theme: 'monikihell', followSystem: false, lightTheme: 'monikihell', darkTheme: 'fjord' },
      ]);
    });
  });
});

describe('tenant default page (tenantSettings)', () => {
  const responses = {
    ...baseResponses(me('admin', false), MANUAL),
    'GET /api/tenant/settings': { body: { settings: { defaultTheme: 'fjord' } } },
    'PUT /api/tenant/settings': { body: { settings: { defaultTheme: 'kupfer' } } },
  };

  it('marks the stored default and saves a new one via tenantSettings', async () => {
    const fetchMock = renderSettings('/settings/defaults', responses);

    await screen.findByRole('heading', { level: 1, name: 'Default for the tenant' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Fjord' }).getAttribute('aria-pressed')).toBe(
        'true',
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'Kupfer' }));
    await waitFor(() => {
      expect(putBodies(fetchMock)).toEqual([{ defaultTheme: 'kupfer' }]);
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Kupfer' }).getAttribute('aria-pressed')).toBe(
        'true',
      );
    });
    expect(screen.getByRole('button', { name: 'Fjord' }).getAttribute('aria-pressed')).toBe(
      'false',
    );
  });
});

/**
 * Card B2 (docs/spec/10 §8): the wordmark in the settings header is the way
 * out — it links to the same page a login lands on, and clicking it leaves
 * every /settings/* route.
 */
function LocationReadout() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderSettingsApp(path: string, user: unknown) {
  mockFetch(baseResponses(user, MANUAL));
  return renderWithProviders(
    <ThemeProvider>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
        <LocationReadout />
      </MemoryRouter>
    </ThemeProvider>,
  );
}

function settingsHomeLink(container: HTMLElement): HTMLAnchorElement | null {
  return container.querySelector<HTMLAnchorElement>('a.settings-header__home');
}

describe('settings wordmark leads to the home page (card B2)', () => {
  it('links to the current tenant home and clicking it navigates there', async () => {
    const { container } = renderSettingsApp('/settings/appearance', me('user', false));
    await screen.findByText('MONIKI');

    const link = settingsHomeLink(container);
    expect(link?.getAttribute('href')).toBe('/t/demo');
    if (link === null) {
      throw new Error('the settings header has no wordmark link');
    }
    fireEvent.click(link);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="location"]')?.textContent).toBe('/t/demo');
    });
  });

  it('leads to the tenant picker when the session has no tenant selected', async () => {
    const soloTenant = { key: 'solo', name: 'Solo', role: 'user' as const };
    const user = {
      user: { id: 'u1', name: 'Ada', email: 'ada@example.com', isInstanceAdmin: false },
      tenant: null,
      tenants: [soloTenant],
    };
    const { container } = renderSettingsApp('/settings/appearance', user);
    await screen.findByText('MONIKI');

    const link = settingsHomeLink(container);
    expect(link?.getAttribute('href')).toBe('/select-tenant');
    if (link === null) {
      throw new Error('the settings header has no wordmark link');
    }
    fireEvent.click(link);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="location"]')?.textContent).toBe(
        '/select-tenant',
      );
    });
  });
});
