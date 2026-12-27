// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router';
import { AccountPage, initialsFor } from '../../src/web/pages/settings-account';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

/**
 * Card E2: the «My account» page. The English pack is the real
 * `locales/en/settings.json` (initWebI18n loads it), so the assertions
 * quote the shipped copy. Covers: initials avatar, on-the-fly name/e-mail
 * commits (including the taken-address toast), the language select with its
 * default option, the password dialog's policy gate and the sign-out-others
 * toast.
 */

const ME = {
  user: {
    id: 'u1',
    name: 'Ada Lovelace',
    email: 'ada@example.com',
    isInstanceAdmin: false,
    locale: null,
  },
  tenant: { key: 'demo', name: 'Demo', role: 'user' },
  tenants: [{ key: 'demo', name: 'Demo', role: 'user' }],
  instanceUiLanguage: 'en',
};

const LANGUAGES = {
  defaultLanguage: 'en',
  languages: [
    { code: 'en', name: 'English', version: '0.2.14', status: 'built-in', builtIn: true },
    { code: 'de', name: 'Deutsch', version: '0.1.0', status: 'enabled', builtIn: false },
  ],
};

const SESSIONS = {
  sessions: [
    {
      tenant: 'Demo',
      current: true,
      createdAt: '2026-04-01T10:00:00.000Z',
      lastActivityAt: '2026-04-02T10:00:00.000Z',
      expiresAt: '2026-04-16T10:00:00.000Z',
    },
    {
      tenant: 'Demo',
      current: false,
      createdAt: '2026-03-30T10:00:00.000Z',
      lastActivityAt: '2026-03-31T10:00:00.000Z',
      expiresAt: '2026-04-14T10:00:00.000Z',
    },
  ],
};

const ACCOUNT_OK = { id: 'u1', email: 'ada@example.com', name: 'Ada Lovelace', locale: null };

function renderPage() {
  return renderWithProviders(
    <MemoryRouter initialEntries={['/settings/account']}>
      <AccountPage />
    </MemoryRouter>,
  );
}

function baseFetch(overrides: Record<string, { status?: number; body: unknown }> = {}) {
  return mockFetch({
    'GET /api/auth/me': { body: ME },
    'GET /api/languages': { body: LANGUAGES },
    'GET /api/account/sessions': { body: SESSIONS },
    ...overrides,
  });
}

installCleanup();

describe('initialsFor', () => {
  it('takes the first letters of up to two words and falls back to the e-mail', () => {
    expect(initialsFor('Ada Lovelace', 'ada@example.com')).toBe('AL');
    expect(initialsFor('Ada', 'ada@example.com')).toBe('A');
    expect(initialsFor('  ', 'ada@example.com')).toBe('A');
  });
});

describe('AccountPage', () => {
  it('shows the avatar, the current values and the session table', async () => {
    baseFetch();
    renderPage();

    expect(await screen.findByText('AL')).toBeTruthy();
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Ada Lovelace');
    expect((screen.getByLabelText('Email address') as HTMLInputElement).value).toBe(
      'ada@example.com',
    );
    // No personal locale yet: the select shows the instance-default option.
    const select = screen.getByLabelText('Interface language');
    expect((select as HTMLSelectElement).value).toBe('');
    expect(screen.getByRole('option', { name: 'Instance default (English)' })).toBeTruthy();
    // Both sessions listed, exactly one marked as this device.
    expect(screen.getAllByText('Demo')).toHaveLength(2);
    expect(screen.getAllByText('This device')).toHaveLength(1);
    expect(screen.getByText('Active sessions')).toBeTruthy();
    // Link to the API tokens page is present.
    expect(screen.getByRole('link', { name: 'API tokens' }).getAttribute('href')).toBe(
      '/settings/tokens',
    );
  });

  it('saves the display name on blur with a toast', async () => {
    const fetchMock = baseFetch({
      'PUT /api/account': { body: { ...ACCOUNT_OK, name: 'Ada L.' } },
    });
    renderPage();
    const nameInput = await screen.findByLabelText('Name');
    fireEvent.change(nameInput, { target: { value: 'Ada L.' } });
    fireEvent.blur(nameInput);

    expect(await screen.findByText('Name saved')).toBeTruthy();
    const put = fetchMock.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === 'PUT',
    );
    expect(JSON.parse(String((put?.[1] as RequestInit).body))).toEqual({ name: 'Ada L.' });
  });

  it('surfaces a taken e-mail as an i18n toast and keeps the stored value', async () => {
    baseFetch({
      'PUT /api/account': {
        status: 409,
        body: { error: { code: 'email_taken', message: 'That email address is already in use' } },
      },
    });
    renderPage();
    const emailInput = await screen.findByLabelText('Email address');
    fireEvent.change(emailInput, { target: { value: 'taken@example.com' } });
    fireEvent.blur(emailInput);

    expect(await screen.findByText('That email address is already in use')).toBeTruthy();
    // The field reverts to the value the server holds.
    await waitFor(() => expect((emailInput as HTMLInputElement).value).toBe('ada@example.com'));
  });

  it('writes the chosen language through the account service', async () => {
    const fetchMock = baseFetch({
      'PUT /api/account': { body: { ...ACCOUNT_OK, locale: 'de' } },
    });
    renderPage();
    const select = await screen.findByLabelText('Interface language');
    fireEvent.change(select, { target: { value: 'de' } });

    expect(await screen.findByText('Language saved')).toBeTruthy();
    const body = JSON.parse(
      String(
        (
          fetchMock.mock.calls.find(
            (call) => (call[1] as RequestInit | undefined)?.method === 'PUT',
          )?.[1] as RequestInit
        ).body,
      ),
    );
    expect(body).toEqual({ locale: 'de' });
  });

  it('gates the password dialog on the policy and the repeat match', async () => {
    const fetchMock = baseFetch({
      'POST /api/account/password': { body: {} },
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Change password' }));
    const dialog = await screen.findByRole('dialog');
    const submit = within(dialog).getByRole('button', { name: 'Change password' });

    within(dialog).getByLabelText('Current password');
    within(dialog).getByLabelText('New password');
    fireEvent.change(within(dialog).getByLabelText('New password'), {
      target: { value: 'short-12345' },
    });
    fireEvent.change(within(dialog).getByLabelText('Repeat new password'), {
      target: { value: 'different-12345' },
    });
    expect(within(dialog).getByText('The passwords are not identical')).toBeTruthy();
    expect((submit as HTMLButtonElement).disabled).toBe(true);

    // Long enough and identical: current + new + repeat submit.
    fireEvent.change(within(dialog).getByLabelText('Current password'), {
      target: { value: 'old-secret-12345' },
    });
    fireEvent.change(within(dialog).getByLabelText('New password'), {
      target: { value: 'new-secret-12345' },
    });
    fireEvent.change(within(dialog).getByLabelText('Repeat new password'), {
      target: { value: 'new-secret-12345' },
    });
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(submit);

    expect(await screen.findByText('Password changed')).toBeTruthy();
    const call = fetchMock.mock.calls.find(
      (entry) => (entry[1] as RequestInit | undefined)?.method === 'POST',
    );
    expect(JSON.parse(String((call?.[1] as RequestInit).body))).toEqual({
      current: 'old-secret-12345',
      next: 'new-secret-12345',
    });
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  });

  it('signs out other sessions and reports the count', async () => {
    const fetchMock = baseFetch({
      'POST /api/account/sessions/sign-out-others': { body: { signedOut: 1 } },
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out other sessions' }));

    // count 1 selects the `_one` plural of the real pack.
    expect(await screen.findByText('One other session signed out')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/account/sessions/sign-out-others',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('picks a theme tile immediately', async () => {
    baseFetch();
    renderPage();
    await screen.findByText('AL');
    // Outside the ThemeProvider the local controller paints the document.
    // With the system reporting light, the light tile also becomes the
    // resolved theme; a dark pick would only arm the dark partner.
    fireEvent.click(screen.getByRole('button', { name: /Salbei/ }));
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('salbei'));
  });
});
