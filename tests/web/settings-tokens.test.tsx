// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import i18n from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import { TokensPage } from '../../src/web/pages/settings-tokens';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

/**
 * Card E1: the API-tokens page — empty state, the Intl-formatted token
 * table, the create form (expiry clamped to >= 1 day, past dates block the
 * submit), the once-shown secret dialog (copy, close forgets the secret and
 * refetches) and the revoke confirm flow; tenant admins additionally see the
 * foreign tokens with their owner.
 */

// The orchestrator adds `language`/`tokens` to locales/en/settings.json;
// tests ship the same English strings so assertions are the real UI copy.
i18n.addResourceBundle(
  'en',
  'settings',
  {
    tokens: {
      title: 'API tokens',
      subtitle: 'Bearer tokens for the MCP endpoint and the API. Each token acts as you.',
      yourTokens: 'Your tokens',
      allTokens: 'All tokens in this tenant',
      colName: 'Name',
      colOwner: 'Owner',
      colCreated: 'Created',
      colLastUsed: 'Last used',
      colExpires: 'Expires',
      revoke: 'Revoke',
      confirmRevoke: 'Confirm',
      cancel: 'Cancel',
      never: 'Never',
      noExpiry: 'No expiry',
      empty: 'No tokens yet — create one below.',
      nameLabel: 'Name',
      expiryLabel: 'Expires on (optional)',
      create: 'Create token',
      secretTitle: 'Your new token',
      secretAria: 'Token secret',
      secretOnce: 'Shown only once — copy it now. It can never be shown again.',
      copy: 'Copy',
      copied: 'Copied',
      done: 'Done',
      mcpTitle: 'MCP access',
      mcpHint: 'Point an MCP client at {{endpoint}} and send this header with one of your tokens:',
      mcpHeader: 'Authorization: Bearer <token>',
    },
  },
  true,
  true,
);

// jsdom has no clipboard; each test installs a recording one.
let writeText: ReturnType<typeof vi.fn>;

function stubClipboard(): void {
  writeText = vi.fn(async (_text: string) => undefined as void);
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
}

function me(role: 'admin' | 'user') {
  const tenant = { key: 'demo', name: 'Demo', role };
  return {
    user: { id: 'u1', name: 'Ada', email: 'ada@example.com', isInstanceAdmin: false },
    tenant,
    tenants: [tenant],
  };
}

const OWN = {
  id: 't1',
  name: 'CLI',
  createdAt: '2026-03-05T12:00:00.000Z',
  lastUsedAt: '2026-03-20T08:30:00.000Z',
  expiresAt: null,
  ownerId: 'u1',
  ownerName: 'Ada',
};

const FOREIGN = {
  id: 't2',
  name: 'Bot key',
  createdAt: '2026-04-01T12:00:00.000Z',
  lastUsedAt: null,
  expiresAt: '2026-12-31T00:00:00.000Z',
  ownerId: 'u2',
  ownerName: 'Bob',
};

function renderTokens(
  role: 'admin' | 'user',
  tokens: unknown[],
  extra: Record<string, unknown> = {},
) {
  const fetchMock = mockFetch({
    'GET /api/auth/me': { body: me(role) },
    'GET /api/tokens': { body: { tokens } },
    ...extra,
  });
  renderWithProviders(<TokensPage />);
  return fetchMock;
}

function formatted(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(iso));
}

const SECRET = 'mk_live_sik_verysecret01';

// installCleanup registers the shared teardown once for this file.
installCleanup();

describe('tokens page (lists, create dialog, revoke)', () => {
  it('shows the empty state and the MCP hint with the current origin', async () => {
    renderTokens('user', []);

    await screen.findByRole('heading', { level: 1, name: 'API tokens' });
    expect(screen.getByText('No tokens yet — create one below.')).toBeTruthy();
    expect(
      screen.getByText(
        `Point an MCP client at ${window.location.origin}/mcp and send this header with one of your tokens:`,
      ),
    ).toBeTruthy();
    expect(screen.getByText('Authorization: Bearer <token>')).toBeTruthy();
  });

  it('renders the list with Intl-formatted dates and the once/never cells', async () => {
    // The server already includes the foreign row here — non-admins ignore it.
    renderTokens('user', [OWN, FOREIGN]);

    await screen.findByText('CLI');
    expect(screen.getByText(formatted(OWN.createdAt))).toBeTruthy();
    expect(screen.getByText(formatted(OWN.lastUsedAt as string))).toBeTruthy();
    expect(screen.getByText('No expiry')).toBeTruthy();
    expect(screen.queryByText('Bot key')).toBeNull();
    expect(screen.queryByText('All tokens in this tenant')).toBeNull();
    expect(screen.queryByText('Bob')).toBeNull();
  });

  it('tenant admins additionally see the foreign tokens with their owner', async () => {
    renderTokens('admin', [OWN, FOREIGN]);

    expect(await screen.findByText('Bot key')).toBeTruthy();
    expect(screen.getByText('Bob')).toBeTruthy();
    expect(screen.getByText('Never')).toBeTruthy();
    expect(screen.getByText(formatted(FOREIGN.expiresAt as string))).toBeTruthy();
    expect(
      screen.getByRole('heading', { level: 2, name: 'All tokens in this tenant' }),
    ).toBeTruthy();
    // Own tokens stay in the personal section.
    const ownSection = screen
      .getByRole('heading', { level: 2, name: 'Your tokens' })
      .closest('section') as HTMLElement;
    expect(within(ownSection).getByText('CLI')).toBeTruthy();
  });

  it('tenant admins can revoke a foreign token after confirmation', async () => {
    const fetchMock = renderTokens('admin', [OWN, FOREIGN], {
      'DELETE /api/tokens/t2': { body: {} },
    });

    await screen.findByText('Bot key');
    const adminSection = screen
      .getByRole('heading', { level: 2, name: 'All tokens in this tenant' })
      .closest('section') as HTMLElement;
    fireEvent.click(within(adminSection).getByRole('button', { name: 'Revoke' }));
    fireEvent.click(await within(adminSection).findByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/tokens/t2',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
  });

  it('a past expiry date blocks the submit button', async () => {
    renderTokens('user', []);

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'CI' } });
    const submit = screen.getByRole('button', { name: 'Create token' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);

    fireEvent.change(screen.getByLabelText('Expires on (optional)'), {
      target: { value: '2000-01-01' },
    });
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Expires on (optional)'), { target: { value: '' } });
    expect(submit.disabled).toBe(false);
  });

  it('create shows the secret exactly once; copy copies, close forgets and refetches', async () => {
    stubClipboard();
    const fetchMock = renderTokens('user', [], {
      'POST /api/tokens': {
        body: { id: 't9', name: 'CI', token: SECRET, expiresAt: null },
      },
    });

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'CI' } });
    fireEvent.submit(document.querySelector('form.token-create__form') as HTMLElement);

    const dialog = await screen.findByRole('dialog', { name: 'Your new token' });
    expect((screen.getByLabelText('Token secret') as HTMLInputElement).value).toBe(SECRET);
    expect(screen.getByText(/Shown only once/)).toBeTruthy();
    // Focus lands on the close (Done) control.
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Done' }));

    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(SECRET);
    });
    expect(await within(dialog).findByRole('button', { name: 'Copied' })).toBeTruthy();

    const getListCalls = (): number =>
      fetchMock.mock.calls.filter(
        (call) =>
          call[0] === '/api/tokens' &&
          ((call[1] as RequestInit | undefined)?.method ?? 'GET') === 'GET',
      ).length;
    const before = getListCalls();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    // The secret is gone from the DOM and the list refetched without it.
    expect(document.body.textContent).not.toContain(SECRET);
    await waitFor(() => {
      expect(getListCalls()).toBeGreaterThan(before);
    });
    expect(screen.queryByText(SECRET)).toBeNull();
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('Escape closes the secret card without losing the invalidation', async () => {
    stubClipboard();
    renderTokens('user', [], {
      'POST /api/tokens': { body: { id: 't9', name: 'CI', token: SECRET, expiresAt: null } },
    });

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'CI' } });
    fireEvent.submit(document.querySelector('form.token-create__form') as HTMLElement);
    const dialog = await screen.findByRole('dialog', { name: 'Your new token' });

    fireEvent.keyDown(within(dialog).getByRole('button', { name: 'Done' }), { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('revoke asks for confirmation and then DELETEs the token', async () => {
    const fetchMock = renderTokens('user', [OWN], {
      'DELETE /api/tokens/t1': { body: {} },
    });

    await screen.findByText('CLI');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    // The row flipped into the confirm state; nothing deleted yet.
    expect(await screen.findByRole('button', { name: 'Confirm' })).toBeTruthy();
    expect(
      fetchMock.mock.calls.some(
        (call) => (call[1] as RequestInit | undefined)?.method === 'DELETE',
      ),
    ).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/tokens/t1',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
  });

  it('Enter on the open confirm row confirms the revoke', async () => {
    const fetchMock = renderTokens('user', [OWN], {
      'DELETE /api/tokens/t1': { body: {} },
    });

    await screen.findByText('CLI');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    const confirm = await screen.findByRole('button', { name: 'Confirm' });

    fireEvent.keyDown(confirm, { key: 'Enter' });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/tokens/t1',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
  });

  it('cancel (click or Escape) revokes nothing', async () => {
    const fetchMock = renderTokens('user', [OWN], {
      'DELETE /api/tokens/t1': { body: {} },
    });

    await screen.findByText('CLI');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('button', { name: 'Revoke' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    const confirm = await screen.findByRole('button', { name: 'Confirm' });
    fireEvent.keyDown(confirm, { key: 'Escape' });
    expect(await screen.findByRole('button', { name: 'Revoke' })).toBeTruthy();

    expect(
      fetchMock.mock.calls.some(
        (call) => (call[1] as RequestInit | undefined)?.method === 'DELETE',
      ),
    ).toBe(false);
  });

  it('a 404 on revoke surfaces an error note', async () => {
    renderTokens('user', [OWN], {
      'DELETE /api/tokens/t1': {
        status: 404,
        body: { error: { code: 'not_found', message: 'Token not found.' } },
      },
    });

    await screen.findByText('CLI');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('Token not found.');
    });
  });
});
