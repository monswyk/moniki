// @vitest-environment jsdom
import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installCleanup, locationText, mockFetch, renderApp } from './helpers';

installCleanup();

const anonymous = {
  status: 401,
  body: { error: { code: 'unauthorized', message: 'Authentication required' } },
};

describe('route guard', () => {
  it('sends anonymous users to /login with the next parameter', async () => {
    mockFetch({ 'GET /api/auth/me': anonymous });

    renderApp('/t/acme?draft=1');

    await waitFor(() => expect(locationText()).toBe('/login?next=%2Ft%2Facme%3Fdraft%3D1'));
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
  });

  it('sends users without a selected tenant to /select-tenant', async () => {
    mockFetch({
      'GET /api/auth/me': {
        body: {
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
        },
      },
      'POST /api/auth/tenant': { body: { key: 'beta', name: 'Beta', role: 'admin' } },
      'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    });

    renderApp('/t/alpha');

    await waitFor(() => expect(locationText()).toBe('/select-tenant'));
    expect(screen.getByRole('heading', { name: 'Select a tenant' })).toBeTruthy();
  });
});
