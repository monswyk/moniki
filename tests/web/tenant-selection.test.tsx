// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installCleanup, locationText, mockFetch, renderApp } from './helpers';

installCleanup();

const unselected = {
  user: {
    id: 'u-1',
    email: 'ada@example.com',
    name: 'Ada',
    isInstanceAdmin: false,
    locale: 'en',
  },
  tenant: null,
  tenants: [
    { key: 'alpha', name: 'Alpha', role: 'user' },
    { key: 'beta', name: 'Beta', role: 'admin' },
  ],
};

describe('tenant selection', () => {
  it('selects a tenant and opens its home', async () => {
    const fetchMock = mockFetch({
      'GET /api/auth/me': { body: unselected },
      'POST /api/auth/tenant': { body: { key: 'beta', name: 'Beta', role: 'admin' } },
      'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    });

    renderApp('/select-tenant');

    // Both memberships are offered by auth.me.
    fireEvent.click(await screen.findByRole('button', { name: 'Beta' }));

    await waitFor(() => expect(locationText()).toBe('/t/beta'));
    const calls = fetchMock.mock.calls.map(
      (call) => [call[0], (call[1] as RequestInit | undefined)?.body] as const,
    );
    expect(calls).toContainEqual(['/api/auth/tenant', JSON.stringify({ tenantKey: 'beta' })]);
    expect(screen.getByText('Welcome')).toBeTruthy();
  });
});
