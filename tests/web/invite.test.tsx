// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installCleanup, locationText, mockFetch, renderApp } from './helpers';

installCleanup();

const auth = {
  user: { id: 'u-9', email: 'invited@example.com', name: 'Invited', isInstanceAdmin: false },
  tenant: { key: 'acme', name: 'Acme', role: 'user' },
  tenants: [{ key: 'acme', name: 'Acme', role: 'user' }],
};

const anonymous = {
  status: 401,
  body: { error: { code: 'unauthorized', message: 'Authentication required' } },
};

const info = { body: { version: '0.0.0-test', commit: 'deadbee' } };

const TOKEN = 'tok-abc_123-456';

function fillAcceptForm(password = 'invited-passphrase-99', confirm = password) {
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Invited' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: confirm } });
  fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
}

describe('invite accept page', () => {
  it('shows the login layout with the invitation form', async () => {
    mockFetch({
      'GET /api/auth/me': anonymous,
      'GET /api/system/info': info,
    });

    renderApp(`/invite/${TOKEN}`);

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Knowledge you can find.' }),
    ).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Accept invitation' })).toBeTruthy();
    expect(screen.getByLabelText('Name')).toBeTruthy();
    expect(screen.getByLabelText('Password')).toBeTruthy();
    expect(screen.getByLabelText('Confirm password')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create account' })).toBeTruthy();
  });

  it('posts the token with the form and signs the invitee in', async () => {
    const fetchMock = mockFetch({
      'GET /api/auth/me': anonymous,
      'GET /api/system/info': info,
      'POST /api/invitations/accept': { body: auth },
    });

    renderApp(`/invite/${TOKEN}`);
    fillAcceptForm();

    await waitFor(() => expect(locationText()).toBe('/t/acme'));
    const call = fetchMock.mock.calls.find(
      ([url, init]) => url === '/api/invitations/accept' && init?.method === 'POST',
    );
    expect(call).toBeDefined();
    expect(JSON.parse(String(call![1]?.body))).toEqual({
      token: TOKEN,
      name: 'Invited',
      password: 'invited-passphrase-99',
    });
  });

  it('rejects mismatching passwords before any request', async () => {
    const fetchMock = mockFetch({
      'GET /api/auth/me': anonymous,
      'GET /api/system/info': info,
      'POST /api/invitations/accept': { body: auth },
    });

    renderApp(`/invite/${TOKEN}`);
    fillAcceptForm('invited-passphrase-99', 'invited-passphrase-98');

    await waitFor(() => expect(screen.getByRole('alert').textContent).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toBe('The two passwords do not match');
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/invitations/accept')).toBe(false);
    expect(locationText()).toBe(`/invite/${TOKEN}`);
  });

  it('shows the server answer for an invalid or expired token on the same page', async () => {
    mockFetch({
      'GET /api/auth/me': anonymous,
      'GET /api/system/info': info,
      'POST /api/invitations/accept': {
        status: 400,
        body: {
          error: {
            code: 'invalid_invitation',
            message: 'This invitation link is invalid, expired or has already been used',
          },
        },
      },
    });

    renderApp(`/invite/${TOKEN}`);
    fillAcceptForm();

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'This invitation link is invalid, expired or has already been used',
      ),
    );
    expect(locationText()).toBe(`/invite/${TOKEN}`);
  });
});
