// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import i18n from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import { McpPage } from '../../src/web/pages/settings-mcp';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

/**
 * Card F7: the "MCP and API" page — the tenant switch (admins only, off
 * needs a confirmation that PUTs mcpEnabled=false, instance-off disables it),
 * the token lists with the access column, the create form (Read only
 * preselected, access sent to the service), the once-shown secret (gone after
 * Done) and the "Connect a client" block whose command carries the fresh
 * secret while the card is open.
 */

// The bundles own the real copy; tests ship the same English strings so
// assertions are the real UI copy.
i18n.addResourceBundle(
  'en',
  'settings',
  {
    tokens: {
      title: 'MCP and API',
      subtitle:
        'Connect AI assistants and scripts to this tenant. Each token acts as you. Read-only tokens cannot change anything.',
      tenantTitle: 'MCP access for the tenant «{{name}}»',
      tenantHint:
        'Applies to everyone in this tenant. When off, tokens still work for the API. Only tenant admins see this switch.',
      switchAria: 'MCP access',
      mcpOn: 'On',
      mcpOff: 'Off',
      instanceOff: 'Disabled for the whole instance',
      confirmOff: 'Connected clients lose access immediately. Turn off MCP access?',
      offNotice: 'MCP is switched off. Tokens still work for the API.',
      yourTokens: 'Your tokens',
      otherTokens: 'Other tokens in this tenant',
      colName: 'Name',
      colAccess: 'Access',
      colOwner: 'Owner',
      colCreated: 'Created',
      colLastUsed: 'Last used',
      colExpires: 'Expires',
      colAction: 'Action',
      accessRead: 'Read only',
      accessFull: 'Full access',
      empty: 'No tokens yet — create one below.',
      revoke: 'Revoke',
      confirmRevoke: 'Confirm',
      cancel: 'Cancel',
      never: 'Never',
      noExpiry: 'No expiry',
      newToken: 'New token',
      nameLabel: 'Name',
      namePlaceholder: 'e.g. Laptop',
      accessLabel: 'Access',
      expiryLabel: 'Expires on (optional)',
      create: 'Create token',
      secretTitle: 'Your new token',
      secretAria: 'Token secret',
      secretOnce: 'Copy your token now. It is shown only once.',
      copy: 'Copy',
      copied: 'Copied',
      done: 'Done',
      connectTitle: 'Connect a client',
      connectHint:
        'No Node.js needed. Works with every client that speaks MCP over HTTP; Claude Desktop uses the extension.',
      addressLabel: 'Address',
      headerLabel: 'Header',
      headerValue: 'Authorization: Bearer <token>',
      desktopLabel: 'Claude Desktop',
      desktopHint: 'Install the extension, then enter the address and a token.',
      desktopDownload: 'Download extension',
      claudeCodeLabel: 'Claude Code',
      commandTemplate: 'claude mcp add --transport http moniki {{endpoint}} --header "{{header}}"',
      copyAddress: 'Copy address',
      copyHeader: 'Copy header',
      copyCommand: 'Copy command',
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
  access: 'full',
  createdAt: '2026-03-05T12:00:00.000Z',
  lastUsedAt: '2026-03-20T08:30:00.000Z',
  expiresAt: null,
  ownerId: 'u1',
  ownerName: 'Ada',
};

const FOREIGN = {
  id: 't2',
  name: 'Bot key',
  access: 'read',
  createdAt: '2026-04-01T12:00:00.000Z',
  lastUsedAt: null,
  expiresAt: '2026-12-31T00:00:00.000Z',
  ownerId: 'u2',
  ownerName: 'Bob',
};

const SETTINGS_DEFAULT = { settings: {}, instanceMcpEnabled: true };

function renderMcp(role: 'admin' | 'user', tokens: unknown[], extra: Record<string, unknown> = {}) {
  const fetchMock = mockFetch({
    'GET /api/auth/me': { body: me(role) },
    'GET /api/tokens': { body: { tokens } },
    'GET /api/tenant/settings': { body: SETTINGS_DEFAULT },
    'PUT /api/tenant/settings': {
      body: { settings: { mcpEnabled: true }, instanceMcpEnabled: true },
    },
    ...extra,
  });
  renderWithProviders(<McpPage />);
  return fetchMock;
}

function formatted(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(iso));
}

const SECRET = 'mk_live_sik_verysecret01';

const DEFAULT_COMMAND = `claude mcp add --transport http moniki ${window.location.origin}/mcp --header "Authorization: Bearer <token>"`;

function textContains(fragment: string): (content: string, element: Element | null) => boolean {
  return (content, element) =>
    element !== null && element.tagName === 'CODE' && element.textContent !== null
      ? element.textContent.includes(fragment)
      : false;
}

// installCleanup registers the shared teardown once for this file.
installCleanup();

describe('MCP and API page (switch, lists, create, connect)', () => {
  it('shows the empty state and the connect block with address and command', async () => {
    renderMcp('user', []);

    await screen.findByRole('heading', { level: 1, name: 'MCP and API' });
    expect(screen.getByText('No tokens yet — create one below.')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Connect a client' })).toBeTruthy();
    expect(screen.getByText(`${window.location.origin}/mcp`)).toBeTruthy();
    expect(screen.getByText('Authorization: Bearer <token>')).toBeTruthy();
    expect(screen.getByText(DEFAULT_COMMAND)).toBeTruthy();
  });

  it('offers the Claude Desktop extension download (card F8)', async () => {
    renderMcp('user', []);
    await screen.findByRole('heading', { level: 2, name: 'Connect a client' });

    expect(
      screen.getByText('Install the extension, then enter the address and a token.'),
    ).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Download extension' });
    expect(link.getAttribute('href')).toBe('/downloads/moniki.mcpb');
    expect(link.hasAttribute('download')).toBe(true);
  });

  it('copy chips copy the address, the header and the command', async () => {
    stubClipboard();
    renderMcp('user', []);
    await screen.findByRole('heading', { level: 2, name: 'Connect a client' });

    fireEvent.click(screen.getByRole('button', { name: 'Copy address' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/mcp`));
    fireEvent.click(screen.getByRole('button', { name: 'Copy header' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Authorization: Bearer <token>'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(DEFAULT_COMMAND));
    // Every chip that copied flips to its Copied state.
    expect(await screen.findAllByRole('button', { name: 'Copied' })).toHaveLength(3);
  });

  it('renders the list with Intl dates and the access label', async () => {
    // The server already includes the foreign row here — non-admins ignore it.
    renderMcp('user', [OWN, FOREIGN]);

    await screen.findByText('CLI');
    expect(screen.getByText(formatted(OWN.createdAt))).toBeTruthy();
    expect(screen.getByText(formatted(OWN.lastUsedAt as string))).toBeTruthy();
    expect(screen.getByText('No expiry')).toBeTruthy();
    const ownSection = screen
      .getByRole('heading', { level: 2, name: 'Your tokens' })
      .closest('section') as HTMLElement;
    expect(within(ownSection).getByText('Full access')).toBeTruthy();
    expect(screen.queryByText('Bot key')).toBeNull();
    expect(screen.queryByText('Other tokens in this tenant')).toBeNull();
    expect(screen.queryByText('Bob')).toBeNull();
  });

  it('tenant admins additionally see the other tokens with owner and access', async () => {
    renderMcp('admin', [OWN, FOREIGN]);

    expect(await screen.findByText('Bot key')).toBeTruthy();
    expect(screen.getByText('Bob')).toBeTruthy();
    const adminSection = screen
      .getByRole('heading', { level: 2, name: 'Other tokens in this tenant' })
      .closest('section') as HTMLElement;
    expect(within(adminSection).getByText('Read only')).toBeTruthy();
    expect(screen.getByText('Never')).toBeTruthy();
    expect(screen.getByText(formatted(FOREIGN.expiresAt as string))).toBeTruthy();
    expect(
      screen.getByRole('heading', { level: 2, name: 'Other tokens in this tenant' }),
    ).toBeTruthy();
    const ownSection = screen
      .getByRole('heading', { level: 2, name: 'Your tokens' })
      .closest('section') as HTMLElement;
    expect(within(ownSection).getByText('CLI')).toBeTruthy();
  });

  it('tenant admins see the switch and turn MCP off only after confirming', async () => {
    const fetchMock = renderMcp('admin', []);

    const switchButton = await screen.findByRole('switch', { name: 'MCP access' });
    expect(
      screen.getByRole('heading', { level: 2, name: 'MCP access for the tenant «Demo»' }),
    ).toBeTruthy();
    expect(switchButton.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(switchButton);
    expect(await screen.findByText(/Connected clients lose access immediately/)).toBeTruthy();
    expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit)?.method === 'PUT')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('switch', { name: 'MCP access' })).toBeTruthy();

    fireEvent.click(screen.getByRole('switch', { name: 'MCP access' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/tenant/settings',
        expect.objectContaining({ method: 'PUT' }),
      );
    });
    const put = fetchMock.mock.calls.find((call) => (call[1] as RequestInit)?.method === 'PUT') as [
      unknown,
      RequestInit,
    ];
    expect(JSON.parse(String(put[1].body))).toEqual({ mcpEnabled: false });
  });

  it('members never see the switch; a switched-off tenant shows only the notice', async () => {
    renderMcp('user', [], {
      'GET /api/tenant/settings': {
        body: { settings: { mcpEnabled: false }, instanceMcpEnabled: true },
      },
    });

    await screen.findByRole('heading', { level: 1, name: 'MCP and API' });
    expect(screen.queryByRole('switch')).toBeNull();
    expect(
      await screen.findByText('MCP is switched off. Tokens still work for the API.'),
    ).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 2, name: 'Connect a client' })).toBeNull();
    // Tokens stay usable for the API: the create form is still there.
    expect(screen.getByRole('button', { name: 'Create token' })).toBeTruthy();
  });

  it('admins also see the notice when the tenant is off, next to a switched switch', async () => {
    const fetchMock = renderMcp('admin', [], {
      'GET /api/tenant/settings': {
        body: { settings: { mcpEnabled: false }, instanceMcpEnabled: true },
      },
    });

    const switchButton = (await screen.findByRole('switch', {
      name: 'MCP access',
    })) as HTMLButtonElement;
    expect(switchButton.getAttribute('aria-checked')).toBe('false');
    expect(switchButton.disabled).toBe(false);
    expect(screen.getByText('MCP is switched off. Tokens still work for the API.')).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 2, name: 'Connect a client' })).toBeNull();

    // Switching on applies without a confirmation.
    fireEvent.click(switchButton);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/tenant/settings',
        expect.objectContaining({ method: 'PUT' }),
      );
    });
  });

  it('with MCP off for the whole instance the switch is disabled with the hint', async () => {
    renderMcp('admin', [], {
      'GET /api/tenant/settings': {
        body: { settings: {}, instanceMcpEnabled: false },
      },
    });

    const switchButton = (await screen.findByRole('switch', {
      name: 'MCP access',
    })) as HTMLButtonElement;
    expect(switchButton.disabled).toBe(true);
    expect(screen.getByText('Disabled for the whole instance')).toBeTruthy();
    expect(screen.getByText('MCP is switched off. Tokens still work for the API.')).toBeTruthy();
  });

  it('create sends the access value with Read only preselected', async () => {
    stubClipboard();
    const fetchMock = renderMcp('user', [], {
      'POST /api/tokens': {
        body: { id: 't9', name: 'CI', access: 'read', token: SECRET, expiresAt: null },
      },
    });

    const access = screen.getByLabelText('Access') as HTMLSelectElement;
    expect(access.value).toBe('read');

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'CI' } });
    fireEvent.submit(document.querySelector('form.token-create__form') as HTMLElement);
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(
        (call) => (call[1] as RequestInit)?.method === 'POST',
      ) as [unknown, RequestInit];
      expect(JSON.parse(String(post[1].body))).toEqual({ name: 'CI', access: 'read' });
    });

    fireEvent.change(access, { target: { value: 'full' } });
    expect(access.value).toBe('full');
  });

  it('the command carries the fresh secret while the card is open and forgets it on Done', async () => {
    stubClipboard();
    const fetchMock = renderMcp('user', [], {
      'POST /api/tokens': {
        body: { id: 't9', name: 'CI', access: 'read', token: SECRET, expiresAt: null },
      },
    });

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'CI' } });
    fireEvent.submit(document.querySelector('form.token-create__form') as HTMLElement);

    const dialog = await screen.findByRole('dialog', { name: 'Your new token' });
    expect(screen.getByLabelText('Token secret').textContent).toBe(SECRET);
    expect(screen.getByText(/Copy your token now/)).toBeTruthy();
    // Focus lands on the close (Done) control.
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Done' }));

    // Directly after creation the Claude command carries the real token.
    expect(screen.getByText(textContains(`Bearer ${SECRET}`))).toBeTruthy();
    // The header row itself keeps the placeholder.
    expect(screen.getByText('Authorization: Bearer <token>')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(SECRET));
    expect(await within(dialog).findByRole('button', { name: 'Copied' })).toBeTruthy();

    const getListCalls = (): number =>
      fetchMock.mock.calls.filter(
        (call) =>
          call[0] === '/api/tokens' &&
          ((call[1] as RequestInit | undefined)?.method ?? 'GET') === 'GET',
      ).length;
    const before = getListCalls();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // The secret is gone from the DOM; the command falls back to <token>.
    expect(document.body.textContent).not.toContain(SECRET);
    expect(screen.getByText(DEFAULT_COMMAND)).toBeTruthy();
    await waitFor(() => expect(getListCalls()).toBeGreaterThan(before));
  });

  it('Escape closes the secret card without losing the secret', async () => {
    stubClipboard();
    renderMcp('user', [], {
      'POST /api/tokens': {
        body: { id: 't9', name: 'CI', access: 'read', token: SECRET, expiresAt: null },
      },
    });

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'CI' } });
    fireEvent.submit(document.querySelector('form.token-create__form') as HTMLElement);
    const dialog = await screen.findByRole('dialog', { name: 'Your new token' });

    fireEvent.keyDown(within(dialog).getByRole('button', { name: 'Done' }), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('a past expiry date blocks the submit button', async () => {
    renderMcp('user', []);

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

  it('revoke asks for confirmation and then DELETEs the token', async () => {
    const fetchMock = renderMcp('user', [OWN], {
      'DELETE /api/tokens/t1': { body: {} },
    });

    await screen.findByText('CLI');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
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

  it('tenant admins can revoke a foreign token after confirmation', async () => {
    const fetchMock = renderMcp('admin', [OWN, FOREIGN], {
      'DELETE /api/tokens/t2': { body: {} },
    });

    await screen.findByText('Bot key');
    const adminSection = screen
      .getByRole('heading', { level: 2, name: 'Other tokens in this tenant' })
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

  it('cancel (click or Escape) revokes nothing', async () => {
    const fetchMock = renderMcp('user', [OWN], {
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
    renderMcp('user', [OWN], {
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
