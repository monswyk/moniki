// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import i18n from 'i18next';
import type { Mock } from 'vitest';
import { describe, expect, it } from 'vitest';
import { LanguagePage } from '../../src/web/pages/settings-language';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

/**
 * Card E1: the Language settings page — the installed-language table with
 * translated status pills, the instance-admin default picker (PUT
 * `/api/languages/default` writing immediately, `null` for the browser
 * default) and the read-only hint for everyone else.
 */

// The orchestrator adds `language`/`tokens` to locales/en/settings.json;
// tests ship the same English strings so assertions are the real UI copy.
i18n.addResourceBundle(
  'en',
  'settings',
  {
    language: {
      title: 'Language',
      subtitle:
        'Installed interface languages and the default that applies unless a user picks their own.',
      empty: 'No languages installed.',
      colName: 'Name',
      colCode: 'Code',
      colVersion: 'Version',
      colStatus: 'Status',
      statusBuiltIn: 'Built in',
      statusEnabled: 'Enabled',
      statusDisabled: 'Disabled',
      defaultSection: 'Default interface language',
      defaultAria: 'Default interface language',
      browserDefault: 'Browser default',
      adminSetsDefault: 'An instance admin sets the default interface language.',
    },
  },
  true,
  true,
);

function me(isInstanceAdmin: boolean) {
  const tenant = { key: 'demo', name: 'Demo', role: 'user' };
  return {
    user: { id: 'u1', name: 'Ada', email: 'ada@example.com', isInstanceAdmin },
    tenant,
    tenants: [tenant],
  };
}

const LANGUAGES = {
  defaultLanguage: null,
  languages: [
    { code: 'en', name: 'English', version: '1.0.0', status: 'built-in', builtIn: true },
    { code: 'de', name: 'Deutsch', version: '2026.11', status: 'enabled', builtIn: false },
    { code: 'es', name: 'Español', version: '0.9.0', status: 'disabled', builtIn: false },
  ],
};

function renderLanguage(isInstanceAdmin: boolean, extra: Record<string, unknown> = {}) {
  const fetchMock = mockFetch({
    'GET /api/auth/me': { body: me(isInstanceAdmin) },
    'GET /api/languages': { body: LANGUAGES },
    ...extra,
  });
  renderWithProviders(<LanguagePage />);
  return fetchMock;
}

function putBodies(fetchMock: Mock): unknown[] {
  return fetchMock.mock.calls
    .filter((call) => (call[1] as RequestInit | undefined)?.method === 'PUT')
    .map((call) => JSON.parse(String((call[1] as RequestInit).body)));
}

// installCleanup registers the shared teardown once for this file.
installCleanup();

describe('language page (installed languages + default picker)', () => {
  it('lists the installed languages with translated status pills', async () => {
    renderLanguage(false);

    await screen.findByRole('heading', { level: 1, name: 'Language' });
    expect(await screen.findByText('English')).toBeTruthy();
    expect(screen.getByText('Deutsch')).toBeTruthy();
    expect(screen.getByText('Español')).toBeTruthy();
    expect(screen.getByText('Built in')).toBeTruthy();
    expect(screen.getByText('Enabled')).toBeTruthy();
    expect(screen.getByText('Disabled')).toBeTruthy();
    expect(screen.getByText('1.0.0')).toBeTruthy();
  });

  it('instance admins get a picker that PUTs the chosen code immediately', async () => {
    const fetchMock = renderLanguage(true, {
      'PUT /api/languages/default': { body: { defaultLanguage: 'de' } },
    });

    await screen.findByText('Built in');
    const select = screen.getByRole('combobox', { name: 'Default interface language' });
    // Only en + enabled languages are offered, led by the browser default.
    const optionNames = [...select.querySelectorAll('option')].map((o) => o.textContent);
    expect(optionNames).toEqual(['Browser default', 'English', 'Deutsch']);

    fireEvent.change(select, { target: { value: 'de' } });
    await waitFor(() => {
      expect(putBodies(fetchMock)).toEqual([{ code: 'de' }]);
    });
    // The PUT answer feeds the cache — the select shows the stored default.
    await waitFor(() => {
      expect((select as HTMLSelectElement).value).toBe('de');
    });
  });

  it('the browser default option sends code null', async () => {
    const fetchMock = renderLanguage(true, {
      'PUT /api/languages/default': { body: { defaultLanguage: 'de' } },
    });
    await screen.findByText('Built in');
    const select = screen.getByRole('combobox', { name: 'Default interface language' });
    fireEvent.change(select, { target: { value: 'de' } });
    await waitFor(() => {
      expect(putBodies(fetchMock)).toHaveLength(1);
    });

    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => {
      expect(putBodies(fetchMock)).toEqual([{ code: 'de' }, { code: null }]);
    });
  });

  it('non-admins see no picker, only the read-only hint', async () => {
    renderLanguage(false);

    await screen.findByRole('heading', { level: 1, name: 'Language' });
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByText('An instance admin sets the default interface language.')).toBeTruthy();
  });
});
