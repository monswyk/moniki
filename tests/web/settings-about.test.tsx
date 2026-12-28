// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import i18n from 'i18next';
import { MemoryRouter } from 'react-router';
import type { Mock } from 'vitest';
import { describe, expect, it, vi } from 'vitest';
import { AboutPage } from '../../src/web/pages/settings-about';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

/**
 * Card F6: the Settings > About page. A member sees version, license and the
 * four stack tables and never fires the instance request; an instance admin
 * additionally gets the tiles (nulls as "Unknown"/"No limit"), "Copy
 * details" carries the instance block for admins only, and a failing
 * instance request never hides version and stack.
 */

// Tests ship the same English strings the orchestrator put into
// locales/en/settings.json so assertions are the real UI copy.
i18n.addResourceBundle(
  'en',
  'settings',
  {
    aboutNav: 'About',
    groupMoniki: 'Moniki',
    about: {
      tagline: 'Lightweight Wiki System',
      source: 'Source on GitHub',
      copy: 'Copy details',
      copied: 'Copied',
      instanceLabel: 'This instance',
      tileNode: 'Node.js',
      nodeRuntime: 'Runtime',
      tileDatabase: 'Database',
      dbConnected: 'Connected',
      dbNotConnected: 'Not connected',
      tileMemory: 'Memory',
      memoryLimit: 'Limit {{value}}',
      noLimit: 'No limit',
      tileUptime: 'Uptime',
      uptimeSince: 'Since last restart',
      tileMcp: 'MCP access',
      mcpEnabled: 'Enabled',
      mcpDisabled: 'Disabled',
      manageAccess: 'Manage access',
      unknown: 'Unknown',
      groupServer: 'Server',
      groupWeb: 'Web interface',
      groupEditor: 'Editor and diagrams',
      groupBuild: 'Build',
      colComponent: 'Component',
      colVersion: 'Version',
      colLicense: 'License',
      unitDays: 'd',
      unitHours: 'h',
      unitMinutes: 'min',
      unitSeconds: 's',
    },
    aboutStackPurposeHttpApi: 'HTTP server and API',
    aboutStackPurposeBundler: 'Web bundler',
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

const ABOUT = {
  version: '9.9.9',
  license: 'AGPL-3.0-only',
  repositoryUrl: 'https://github.com/monswyk/moniki',
  groups: [
    {
      id: 'server',
      components: [
        {
          package: 'fastify',
          name: 'Fastify',
          purposeKey: 'settings:aboutStackPurposeHttpApi',
          version: '5.12.9',
          license: 'MIT',
        },
      ],
    },
    {
      id: 'web',
      components: [
        {
          package: 'vite',
          name: 'Vite',
          purposeKey: 'settings:aboutStackPurposeBundler',
          version: '7.3.8',
          license: null,
        },
      ],
    },
    { id: 'editor', components: [] },
    { id: 'build', components: [] },
  ],
};

const INSTANCE = {
  nodeVersion: 'v24.1.0',
  database: { product: 'PostgreSQL', serverVersion: '17.2', connected: true },
  memory: { rssBytes: 142 * 1024 * 1024, limitBytes: 512 * 1024 * 1024 },
  uptimeSeconds: 3 * 86400 + 4 * 3600,
  mcp: { instanceEnabled: true, tenantEnabled: true },
};

let writeText: Mock;

function stubClipboard(): void {
  writeText = vi.fn(async (_text: string) => undefined as void);
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
}

function renderAbout(isInstanceAdmin: boolean, extra: Record<string, unknown> = {}) {
  const routes: Record<string, { status?: number; body: unknown }> = {
    'GET /api/auth/me': { body: me(isInstanceAdmin) },
    'GET /api/system/about': { body: ABOUT },
    // Declared for members too: any call would make the mock loud, the
    // member test additionally asserts the URL was never requested.
    'GET /api/system/instance': { body: INSTANCE, ...extra },
  };
  const fetchMock = mockFetch(routes);
  renderWithProviders(
    <MemoryRouter>
      <AboutPage />
    </MemoryRouter>,
  );
  return fetchMock;
}

function requestedUrls(fetchMock: Mock): string[] {
  return fetchMock.mock.calls.map((call) => String(call[0]));
}

installCleanup();

describe('About page (card F6)', () => {
  it('shows version, license, source link and the four tables to every user', async () => {
    renderAbout(false);
    const title = await screen.findByRole('heading', { level: 1 });
    expect(title.textContent).toContain('Moniki 9.9.9');
    // Tagline, license and the source link share one meta paragraph.
    const meta = screen.getByText(/Lightweight Wiki System/);
    expect(meta.textContent).toContain('AGPL-3.0-only');
    const link = screen.getByRole('link', { name: 'Source on GitHub' });
    expect(link.getAttribute('href')).toBe('https://github.com/monswyk/moniki');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener');
    for (const name of ['Server', 'Web interface', 'Editor and diagrams', 'Build']) {
      expect(screen.getByRole('heading', { level: 2, name })).toBeTruthy();
    }
    expect(screen.getByText('Fastify').textContent).toBe('Fastify');
    expect(screen.getByText('HTTP server and API').textContent).toBe('HTTP server and API');
    expect(screen.getByText('5.12.9').textContent).toBe('5.12.9');
    // A component whose license resolved to null shows "Unknown".
    expect(screen.getByText('Unknown').textContent).toBe('Unknown');
  });

  it('a member sees no tiles and never requests the instance values', async () => {
    const fetchMock = renderAbout(false);
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByText('Node.js')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Manage access' })).toBeNull();
    expect(requestedUrls(fetchMock)).not.toContain('/api/system/instance');
  });

  it('an instance admin sees the tiles with the real values', async () => {
    renderAbout(true);
    expect(await screen.findByText('v24.1.0')).toBeTruthy();
    expect(screen.getByText('Runtime').textContent).toBe('Runtime');
    expect(screen.getByText(/PostgreSQL 17\.2/)).toBeTruthy();
    expect(screen.getByText('Connected').textContent).toBe('Connected');
    expect(screen.getByText('142 MB').textContent).toBe('142 MB');
    expect(screen.getByText('Limit 512 MB').textContent).toBe('Limit 512 MB');
    expect(screen.getByText('3 d 4 h').textContent).toBe('3 d 4 h');
    expect(screen.getByText('Enabled').textContent).toBe('Enabled');
    // Card F7 renamed the page: manage access now lives at /settings/mcp.
    expect(screen.getByRole('link', { name: 'Manage access' }).getAttribute('href')).toBe(
      '/settings/mcp',
    );
  });

  it('null values render as "Unknown" and "No limit"', async () => {
    renderAbout(true, {
      body: {
        ...INSTANCE,
        database: { product: 'PostgreSQL', serverVersion: null, connected: false },
        memory: { rssBytes: 142 * 1024 * 1024, limitBytes: null },
        uptimeSeconds: 90,
        mcp: { instanceEnabled: false, tenantEnabled: null },
      },
    });
    expect(await screen.findByText('No limit')).toBeTruthy();
    expect(screen.getByText(/PostgreSQL Unknown/)).toBeTruthy();
    expect(screen.getByText('Not connected').textContent).toBe('Not connected');
    expect(screen.getByText('1 min').textContent).toBe('1 min');
    expect(screen.getByText('Disabled').textContent).toBe('Disabled');
  });

  it('a failing instance request does not hide version and stack', async () => {
    renderAbout(true, { status: 500, body: { error: { code: 'boom', message: 'nope' } } });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('Moniki 9.9.9');
    expect(screen.getByRole('heading', { level: 2, name: 'Server' })).toBeTruthy();
  });

  it('copy details carries identity and stack, plus the instance block for admins', async () => {
    stubClipboard();
    renderAbout(true);
    fireEvent.click(await screen.findByRole('button', { name: /Copy details/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = String(writeText.mock.calls[0]?.[0] ?? '');
    expect(text).toContain('Moniki 9.9.9');
    expect(text).toContain('AGPL-3.0-only');
    expect(text).toContain('Fastify (HTTP server and API): 5.12.9 (MIT)');
    expect(text).toContain('This instance');
    expect(text).toContain('Node.js: v24.1.0');
    expect(screen.getByRole('button', { name: /Copied/ })).toBeTruthy();
  });

  it('copy details omits the instance block for members', async () => {
    stubClipboard();
    renderAbout(false);
    fireEvent.click(await screen.findByRole('button', { name: /Copy details/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = String(writeText.mock.calls[0]?.[0] ?? '');
    expect(text).toContain('Moniki 9.9.9');
    expect(text).not.toContain('This instance');
    expect(text).not.toContain('Uptime');
  });
});
