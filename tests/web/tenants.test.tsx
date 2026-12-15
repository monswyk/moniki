// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Mock } from 'vitest';
import { describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router';
import { useLocation } from 'react-router';
import type { ReactElement } from 'react';
import { AppRoutes } from '../../src/web/App';
import { ThemeProvider } from '../../src/web/theme';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

/**
 * Card U13: the "Tenants" page — the instance administrator's table with
 * status badges and Open/Enable row actions, the create dialog with its slug
 * gate and the one-time invitation link revealed after success, and the
 * rule that everyone below instance admin neither sees the INSTANZ menu
 * group nor reaches the page (the tenant services answer 403 there, tested
 * against the real services in tests/server/services/admin/tenants.test.ts).
 */

const MANUAL = {
  theme: 'sand',
  followSystem: false,
  lightTheme: 'sand',
  darkTheme: 'kupfer',
  fontCombo: 'moniki',
};

function me(instanceAdmin: boolean) {
  const tenant = { key: 'demo', name: 'Demo', role: 'admin' };
  return {
    user: {
      id: 'u1',
      name: 'Ada',
      email: 'ada@example.com',
      isInstanceAdmin: instanceAdmin,
    },
    tenant,
    tenants: [tenant],
  };
}

const TENANTS = {
  tenants: [
    {
      id: 't1',
      name: 'Beispiel AG',
      slug: 'beispiel',
      memberCount: 3,
      status: 'active',
      createdAt: '2026-01-05T08:00:00.000Z',
    },
    {
      id: 't2',
      name: 'Alt Archiv',
      slug: 'archiv',
      memberCount: 2,
      status: 'disabled',
      createdAt: '2025-09-01T08:00:00.000Z',
    },
  ],
};

const CREATED = {
  tenant: {
    id: 't3',
    name: 'Neu AG',
    slug: 'neu',
    memberCount: 0,
    status: 'active',
    createdAt: '2026-01-05T08:00:00.000Z',
  },
  invitation: {
    id: 'i1',
    email: 'admin@neu.example',
    role: 'admin',
    url: 'https://wiki.example.com/invite/token-abc',
    expiresAt: '2026-01-12T08:00:00.000Z',
  },
};

function adminResponses(extra: Record<string, unknown> = {}) {
  return {
    'GET /api/auth/me': { body: me(true) },
    'GET /api/me/preferences': {
      body: { preferences: {}, tenantSettings: {}, effective: MANUAL },
    },
    'GET /api/admin/tenants': { body: TENANTS },
    ...extra,
  };
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderTenants(instanceAdmin: boolean, extra: Record<string, unknown> = {}) {
  const responses = instanceAdmin
    ? adminResponses(extra)
    : {
        'GET /api/auth/me': { body: me(false) },
        'GET /api/me/preferences': {
          body: { preferences: {}, tenantSettings: {}, effective: MANUAL },
        },
        ...extra,
      };
  const fetchMock = mockFetch(responses);
  const ui: ReactElement = (
    <ThemeProvider>
      <MemoryRouter initialEntries={['/settings/tenants']}>
        <AppRoutes />
        <LocationProbe />
      </MemoryRouter>
    </ThemeProvider>
  );
  renderWithProviders(ui);
  return fetchMock;
}

function bodiesFor(fetchMock: Mock, method: string, urlPart: string): unknown[] {
  return fetchMock.mock.calls
    .filter((call) => {
      const init = call[1] as RequestInit | undefined;
      return init?.method === method && String(call[0]).includes(urlPart);
    })
    .map((call) =>
      (call[1] as RequestInit).body === undefined
        ? {}
        : JSON.parse(String((call[1] as RequestInit).body)),
    );
}

// installCleanup registers the shared teardown once for this file.
installCleanup();

describe('tenants page (Tenants.dc.html)', () => {
  it('shows the table with badges, short names and the row actions', async () => {
    renderTenants(true);
    expect(await screen.findByText('Beispiel AG')).toBeTruthy();
    expect(screen.getByText('Alt Archiv')).toBeTruthy();
    expect(screen.getByText('beispiel')).toBeTruthy();
    expect(screen.getByText('Active')).toBeTruthy();
    expect(screen.getByText('Disabled')).toBeTruthy();
    expect(screen.getByText('3')).toBeTruthy();
    expect(screen.getByText(/2026/)).toBeTruthy();
    // Active rows offer "Open", disabled rows offer "Enable".
    expect(await screen.findByRole('button', { name: 'Open' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Enable' })).toBeTruthy();
  });

  it('opens a tenant through the existing tenant choice', async () => {
    const fetchMock = renderTenants(true, {
      'POST /api/auth/tenant': {
        body: { key: 'beispiel', name: 'Beispiel AG', role: 'admin' },
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
    await waitFor(() => {
      expect(bodiesFor(fetchMock, 'POST', '/api/auth/tenant')).toEqual([{ tenantKey: 'beispiel' }]);
    });
    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toBe('/t/beispiel');
    });
  });

  it('enables a disabled tenant through the tenant service', async () => {
    const fetchMock = renderTenants(true, {
      'POST /api/admin/tenants/archiv/enable': { body: TENANTS.tenants[1] },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Enable' }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some((call) =>
          String(call[0]).includes('/api/admin/tenants/archiv/enable'),
        ),
      ).toBe(true);
    });
  });

  it('gates the submit button on the slug rule and reveals the invite link after creating', async () => {
    const fetchMock = renderTenants(true, {
      'POST /api/admin/tenants': { body: CREATED },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Create tenant' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create tenant' });
    const submit = within(dialog).getByRole('button', { name: 'Create and invite' });
    expect((submit as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Neu AG' } });
    fireEvent.change(within(dialog).getByLabelText('Short name'), { target: { value: 'NEU' } });
    fireEvent.change(within(dialog).getByLabelText('Email address of the tenant administration'), {
      target: { value: 'admin@neu.example' },
    });
    // Uppercase violates ^[a-z0-9-]{2,40}$ — the dialog must not submit it.
    expect((submit as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(within(dialog).getByLabelText('Short name'), { target: { value: 'neu' } });
    // The hint shows the typed short name in the address, per the screen.
    expect(within(dialog).getByText(/\/t\/neu/)).toBeTruthy();
    fireEvent.click(submit);
    await waitFor(() => {
      expect(bodiesFor(fetchMock, 'POST', '/api/admin/tenants')).toEqual([
        { name: 'Neu AG', slug: 'neu', adminEmail: 'admin@neu.example' },
      ]);
    });

    // Success state: the one-time link with a copy button and "Done".
    expect(
      await within(dialog).findByDisplayValue('https://wiki.example.com/invite/token-abc'),
    ).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Copy' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Create tenant' })).toBeNull();
    });
  });

  it('hides the INSTANZ menu group and redirects a plain user away', async () => {
    renderTenants(false);
    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toBe('/settings/appearance');
    });
    const nav = await screen.findByRole('navigation', { name: 'Settings' });
    expect(within(nav).queryByText('Instance')).toBeNull();
    expect(within(nav).queryByText('Tenants')).toBeNull();
  });

  it('shows the INSTANZ menu group for instance admins', async () => {
    renderTenants(true);
    const nav = await screen.findByRole('navigation', { name: 'Settings' });
    expect(within(nav).getByText('Instance')).toBeTruthy();
    expect(within(nav).getByText('Tenants')).toBeTruthy();
  });
});
