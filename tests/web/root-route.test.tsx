// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installCleanup, locationText, mockFetch, renderApp } from './helpers';

installCleanup();

const user = {
  id: 'u-1',
  email: 'ada@example.com',
  name: 'Ada',
  isInstanceAdmin: false,
  locale: 'en',
};
const acme = { key: 'acme', name: 'Acme', role: 'admin' };
const authBody = { user, tenant: acme, tenants: [acme] };

const anonymous = {
  status: 401,
  body: { error: { code: 'unauthorized', message: 'Authentication required' } },
};
const systemInfo = { body: { version: '0.0.0-test', commit: 'deadbee' } };

function fillLoginForm() {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@example.com' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('root route', () => {
  it('sends anonymous visitors at / to the login page, never the 404', async () => {
    mockFetch({ 'GET /api/auth/me': anonymous });

    renderApp('/');

    await waitFor(() => expect(locationText()).toBe('/login'));
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
  });

  it('preserves the ?next= return target when redirecting from /', async () => {
    mockFetch({ 'GET /api/auth/me': anonymous });

    renderApp('/?next=%2Ft%2Facme%2Fpage%2Fp-1');

    await waitFor(() => expect(locationText()).toBe('/login?next=%2Ft%2Facme%2Fpage%2Fp-1'));
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
  });

  it('sends a signed-in user at / to the tenant overview (start page)', async () => {
    mockFetch({
      'GET /api/auth/me': { body: authBody },
      'GET /api/system/info': systemInfo,
    });

    renderApp('/');

    await waitFor(() => expect(locationText()).toBe('/t/acme'));
    expect(screen.getByText('Welcome')).toBeTruthy();
  });

  it('sends a signed-in user without a selected tenant to the picker', async () => {
    mockFetch({
      'GET /api/auth/me': {
        body: {
          user,
          tenant: null,
          tenants: [
            { key: 'alpha', name: 'Alpha', role: 'user' },
            { key: 'beta', name: 'Beta', role: 'admin' },
          ],
        },
      },
    });

    renderApp('/');

    await waitFor(() => expect(locationText()).toBe('/select-tenant'));
    expect(screen.getByRole('heading', { name: 'Select a tenant' })).toBeTruthy();
  });

  it('lands on the deep link after signing in from a protected route', async () => {
    mockFetch({
      'GET /api/auth/me': anonymous,
      'POST /api/auth/login': { body: authBody },
      'GET /api/system/info': systemInfo,
    });

    renderApp('/t/acme/page/p-1-intro');

    await waitFor(() => expect(locationText()).toBe('/login?next=%2Ft%2Facme%2Fpage%2Fp-1-intro'));
    fillLoginForm();

    await waitFor(() => expect(locationText()).toBe('/t/acme/page/p-1-intro'));
  });

  it('falls back to the start page for a protocol-relative return target', async () => {
    mockFetch({
      'GET /api/auth/me': anonymous,
      'POST /api/auth/login': { body: authBody },
      'GET /api/system/info': systemInfo,
    });

    renderApp('/login?next=%2F%2Fevil.example%2Fphishing');

    fillLoginForm();

    await waitFor(() => expect(locationText()).toBe('/t/acme'));
  });

  it('keeps the 404 page for genuinely unknown paths of signed-in users', async () => {
    mockFetch({
      'GET /api/auth/me': { body: authBody },
      'GET /api/system/info': systemInfo,
    });

    renderApp('/definitely/not/a/route');

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Page not found' })).toBeTruthy(),
    );
    expect(locationText()).toBe('/definitely/not/a/route');
  });

  it('sends anonymous visitors on unknown paths to login with the next target', async () => {
    mockFetch({ 'GET /api/auth/me': anonymous });

    renderApp('/t/acme/typoed?draft=1');

    await waitFor(() =>
      expect(locationText()).toBe('/login?next=%2Ft%2Facme%2Ftypoed%3Fdraft%3D1'),
    );
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
  });
});
