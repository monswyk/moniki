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

const anonymous = {
  status: 401,
  body: { error: { code: 'unauthorized', message: 'Authentication required' } },
};

function fillLoginForm() {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@example.com' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('login page', () => {
  it('renders the brand headline, the form labels and the hints', async () => {
    mockFetch({
      'GET /api/auth/me': anonymous,
      'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    });

    renderApp('/login');

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Knowledge you can find.' }),
    ).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Sign in' })).toBeTruthy();
    expect(screen.getByLabelText('Email')).toBeTruthy();
    expect(screen.getByLabelText('Password')).toBeTruthy();
    expect(screen.getByLabelText('Stay signed in')).toBeTruthy();
    expect(screen.getByText('No account? Your administrator invites you.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  });

  it('redirects to the tenant home after a successful sign-in', async () => {
    mockFetch({
      'GET /api/auth/me': anonymous,
      'POST /api/auth/login': {
        body: {
          user,
          tenant: { key: 'acme', name: 'Acme', role: 'admin' },
          tenants: [{ key: 'acme', name: 'Acme', role: 'admin' }],
        },
      },
      'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    });

    renderApp('/login');
    fillLoginForm();

    await waitFor(() => expect(locationText()).toBe('/t/acme'));
    expect(screen.getByText('Welcome')).toBeTruthy();
  });

  it('shows the error message returned by the API', async () => {
    mockFetch({
      'GET /api/auth/me': anonymous,
      'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
      'POST /api/auth/login': {
        status: 401,
        body: { error: { code: 'invalid_credentials', message: 'Invalid email or password' } },
      },
    });

    renderApp('/login');
    fillLoginForm();

    expect(await screen.findByRole('alert')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('Invalid email or password'),
    );
    expect(locationText()).toBe('/login');
  });
});
