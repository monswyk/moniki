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
 * Card U12: the "Users and groups" page — member and invitation rows with
 * their badges, the client-side search, the invite dialog that reveals the
 * one-time link of card U11 exactly once, the role change and the rename of
 * the group services, and the redirect for plain members.
 */

const MANUAL = {
  theme: 'sand',
  followSystem: false,
  lightTheme: 'sand',
  darkTheme: 'kupfer',
  fontCombo: 'moniki',
};

function me(role: 'admin' | 'user') {
  const tenant = { key: 'demo', name: 'Demo', role };
  return {
    user: { id: 'u1', name: 'Ada', email: 'ada@example.com', isInstanceAdmin: false },
    tenant,
    tenants: [tenant],
  };
}

const USERS = {
  users: [
    { id: 'u1', email: 'ada@example.com', name: 'Ada Lindqvist', role: 'admin', locale: 'en' },
    { id: 'u2', email: 'ben@example.com', name: 'Ben Steiner', role: 'user', locale: 'en' },
  ],
};

const INVITATIONS = {
  invitations: [
    {
      id: 'i1',
      email: 'clara@example.com',
      role: 'user',
      createdAt: '2026-12-14T10:00:00.000Z',
      expiresAt: '2026-12-21T10:00:00.000Z',
    },
  ],
};

const GROUPS = {
  groups: [
    { id: 'g1', name: 'Development', memberCount: 2 },
    { id: 'g2', name: 'Operations', memberCount: 0 },
  ],
};

function baseResponses(role: 'admin' | 'user') {
  return {
    'GET /api/auth/me': { body: me(role) },
    'GET /api/me/preferences': {
      body: { preferences: {}, tenantSettings: {}, effective: MANUAL },
    },
    ...(role === 'admin'
      ? {
          'GET /api/admin/users': { body: USERS },
          'GET /api/admin/invitations': { body: INVITATIONS },
          'GET /api/admin/groups': { body: GROUPS },
          'GET /api/admin/groups/g1/members': {
            body: { members: [{ id: 'u1', email: 'ada@example.com', name: 'Ada Lindqvist' }] },
          },
          'GET /api/admin/groups/g2/members': { body: { members: [] } },
        }
      : {}),
  };
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderUsers(role: 'admin' | 'user', extra: Record<string, unknown> = {}) {
  const responses = { ...baseResponses(role), ...extra };
  const fetchMock = mockFetch(responses);
  const ui: ReactElement = (
    <ThemeProvider>
      <MemoryRouter initialEntries={['/settings/users']}>
        <AppRoutes />
        <LocationProbe />
      </MemoryRouter>
    </ThemeProvider>
  );
  renderWithProviders(ui);
  return fetchMock;
}

function bodiesFor(fetchMock: Mock, method: string): unknown[] {
  return fetchMock.mock.calls
    .filter((call) => (call[1] as RequestInit | undefined)?.method === method)
    .map((call) => JSON.parse(String((call[1] as RequestInit).body)));
}

async function rowTrigger(rowIndex: number): Promise<HTMLElement> {
  const rows = await screen.findAllByRole('row');
  const row = rows[rowIndex + 1];
  if (row === undefined) {
    throw new Error(`row ${String(rowIndex)} is missing`);
  }
  return within(row).getByRole('button', { name: 'Actions' });
}

// installCleanup registers the shared teardown once for this file.
installCleanup();

describe('users table (Admin.dc.html rows, badges, counts)', () => {
  it('renders members and open invitations with the right badges', async () => {
    renderUsers('admin');

    expect(await screen.findByText('Ada Lindqvist')).toBeTruthy();
    // The invitations arrive with their own query — wait for the last row
    // (the invited person carries the e-mail twice: as name and as mail).
    expect((await screen.findAllByText('clara@example.com')).length).toBeGreaterThan(0);
    expect(screen.getByText('ben@example.com')).toBeTruthy();
    // Active for the two members, Invited for the open invitation.
    expect(screen.getAllByText('Active')).toHaveLength(2);
    expect(screen.getAllByText('Invited')).toHaveLength(1);
    expect(screen.getByText('Tenant admin')).toBeTruthy();
    // Ben (member) and Clara (invited as user) share the "Member" label.
    expect(screen.getAllByText('Member')).toHaveLength(2);
    // Tab counters include the invitation in the user count.
    expect(screen.getByRole('tab', { name: 'Users · 3' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Groups · 2' })).toBeTruthy();
    // The avatar carries the initials used by the screen.
    expect(screen.getByText('AL')).toBeTruthy();
  });

  it('filters rows client-side by name or e-mail', async () => {
    renderUsers('admin');
    // Both tables queries must have landed before the first keystroke.
    await screen.findByText('Ada Lindqvist');
    await screen.findAllByText('clara@example.com');
    const search = await screen.findByPlaceholderText('Name or email');

    fireEvent.change(search, { target: { value: 'ben' } });
    expect(screen.getByText('Ben Steiner')).toBeTruthy();
    expect(screen.queryByText('Ada Lindqvist')).toBeNull();
    expect(screen.queryByText('clara@example.com')).toBeNull();

    fireEvent.change(search, { target: { value: 'clara@' } });
    expect(screen.getAllByText('clara@example.com').length).toBeGreaterThan(0);
    expect(screen.queryByText('Ben Steiner')).toBeNull();

    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByText('Ada Lindqvist')).toBeTruthy();
  });

  it('changes a role through the row menu dialog', async () => {
    const fetchMock = renderUsers('admin');

    await screen.findByText('Ben Steiner'); // table rendered, rows stable
    fireEvent.click(await rowTrigger(1)); // Ben Steiner's row
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change role' }));
    const dialog = await screen.findByRole('dialog');
    const select = within(dialog).getByRole('combobox');
    fireEvent.change(select, { target: { value: 'admin' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(bodiesFor(fetchMock, 'PUT')).toEqual([{ role: 'admin' }]);
    });
    const putUrl = fetchMock.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === 'PUT',
    );
    expect(String(putUrl?.[0])).toBe('/api/admin/users/u2/role');
  });
});

describe('invite dialog (card U11 link shown exactly once)', () => {
  it('posts the invitation and reveals the one-time link with the hint', async () => {
    const fetchMock = renderUsers('admin');
    const created = {
      id: 'i2',
      email: 'dana@example.com',
      role: 'user',
      url: 'http://localhost:3000/invite/secret-token-abc',
      expiresAt: '2026-12-21T12:00:00.000Z',
    };
    // The mock answers "POST /api/admin/invitations" once; a second POST
    // would throw and fail the test — the link must not be re-requested.
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const key = `${method} ${url}`;
      const all = baseResponses('admin') as Record<string, { body?: unknown }>;
      const body = key === 'POST /api/admin/invitations' ? created : all[key]?.body;
      if (body === undefined) {
        throw new Error(`unexpected ${key}`);
      }
      return new Response(JSON.stringify(body), { status: 200 });
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Invite user' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Email'), {
      target: { value: 'dana@example.com' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Invite' }));

    expect(await within(dialog).findByText('Invite link')).toBeTruthy();
    const linkField = within(dialog).getByLabelText('Invite link') as HTMLInputElement;
    expect(linkField.value).toBe('http://localhost:3000/invite/secret-token-abc');
    expect(within(dialog).getByText('Link valid for 7 days, can only be used once.')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Copy' })).toBeTruthy();
    expect(bodiesFor(fetchMock, 'POST')).toEqual([{ email: 'dana@example.com', role: 'user' }]);
  });
});

describe('groups tab (card 11c services)', () => {
  it('lists groups with member counts and renames one', async () => {
    const fetchMock = renderUsers('admin');

    fireEvent.click(await screen.findByRole('tab', { name: 'Groups · 2' }));
    expect(screen.getByText('Development')).toBeTruthy();
    expect(screen.getByText('Operations')).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
    // The primary action switches to the group creation of this tab.
    expect(screen.getByRole('button', { name: 'Create group' })).toBeTruthy();

    fireEvent.click(await rowTrigger(0)); // Development's row
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const dialog = await screen.findByRole('dialog');
    const nameField = within(dialog).getByLabelText('Name') as HTMLInputElement;
    expect(nameField.value).toBe('Development');
    fireEvent.change(nameField, { target: { value: 'Engineering' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(bodiesFor(fetchMock, 'PUT')).toEqual([{ name: 'Engineering' }]);
    });
  });
});

describe('access control', () => {
  it('redirects a plain member away from the page', async () => {
    const fetchMock = renderUsers('user');

    await waitFor(() => {
      expect(document.querySelector('[data-testid="location"]')?.textContent).toBe(
        '/settings/appearance',
      );
    });
    // No admin endpoint was touched — the page never fires doomed calls.
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.startsWith('/api/admin/'))).toBe(false);
  });
});
