// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router';
import type { ReactElement } from 'react';
import { AppRoutes } from '../../src/web/App';
import { ThemeProvider } from '../../src/web/theme';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

/**
 * Card V6: the "Vaults" page in Settings — menu entry and route are tenant-admin
 * only, the tenant switch is off by default and needs a confirmation to go off,
 * the table shows files, agents ("+n" beyond three) and the last change, the row
 * menu offers rename, access, export and delete, "Manage access" writes grants,
 * the import dialog runs the check first, and the vault trash restores and purges.
 */

const PREFERENCES = {
  preferences: {},
  tenantSettings: {},
  effective: {
    theme: 'monikihell',
    followSystem: false,
    lightTheme: 'monikihell',
    darkTheme: 'fjord',
    fontCombo: 'moniki',
  },
};

const BACKUP_ACCESS = { instance: false, tenant: true, nodes: [] };

function me(role: 'admin' | 'user', instanceAdmin = false) {
  const tenant = { key: 'demo', name: 'Demo', role };
  return {
    user: { id: 'u1', name: 'Ada', email: 'ada@example.com', isInstanceAdmin: instanceAdmin },
    tenant,
    tenants: [tenant],
  };
}

const ENGINEERING = {
  id: 'v1',
  key: 'engineering',
  name: 'Engineering',
  fileCount: 70,
  lastChangeAt: '2026-12-22T10:00:00.000Z',
  lastChangeBy: 'u2',
  lastChangeByName: 'Research agent',
  agents: [
    { id: 'a1', name: 'Research agent' },
    { id: 'a2', name: 'Writing agent' },
  ],
};

const INFRA = {
  id: 'v2',
  key: 'infrastructure',
  name: 'Infrastructure',
  fileCount: 24,
  lastChangeAt: '2026-12-20T09:00:00.000Z',
  lastChangeBy: 'u3',
  lastChangeByName: 'Writing agent',
  agents: [
    { id: 'a2', name: 'Writing agent' },
    { id: 'a3', name: 'Build agent' },
    { id: 'a4', name: 'Review agent' },
    { id: 'a5', name: 'Planner agent' },
  ],
};

const TRASH_ROW = { id: 'v9', key: 'old', name: 'Old vault', deletedAt: 1766000000000 };

const CHECK_RESULT = {
  files: 12,
  folders: 3,
  attachments: 1,
  skipped: { invalid: 2, names: [] as string[] },
  conflicts: { count: 4, names: [] as string[] },
  brokenLinks: { count: 1, names: [] as string[] },
  nonUtf8: { count: 0, names: [] as string[] },
  tooLarge: { count: 0, names: [] as string[] },
};

const JOB_DONE = {
  status: 'succeeded',
  processed: 16,
  total: 16,
  files: 12,
  folders: 3,
  attachments: 1,
  skipped: 2,
  replaced: 0,
  kept_both: 0,
  non_utf8: 0,
  too_large: 0,
  rolled_back: false,
  written_paths: ['Engineering/a.md'],
  written_more: false,
  error: null,
};

function locationSuffix(): string {
  return document.querySelector('[data-testid="location"]')?.textContent ?? '';
}

function LocationDisplay(): ReactElement {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

interface Options {
  role?: 'admin' | 'user';
  enabled?: boolean;
  vaults?: unknown[];
  trash?: unknown[];
  extra?: Record<string, { status?: number; body: unknown }>;
  // card V12: instance admin viewer plus the folder mirror availability
  instanceAdmin?: boolean;
  mirrorAvailable?: boolean;
}

/** Renders the real route table at /settings/vaults: menu and page together. */
function renderVaults({
  role = 'admin',
  enabled = true,
  vaults = [ENGINEERING, INFRA],
  trash = [],
  extra = {},
  instanceAdmin = false,
  mirrorAvailable = false,
}: Options = {}) {
  const fetchMock = mockFetch({
    'GET /api/auth/me': { body: me(role, instanceAdmin) },
    'GET /api/me/preferences': { body: PREFERENCES },
    'GET /api/backup/access': { body: BACKUP_ACCESS },
    'GET /api/tenant/settings': { body: { settings: { vaultsEnabled: enabled } } },
    'PUT /api/tenant/settings': { body: { settings: { vaultsEnabled: false } } },
    'GET /api/vaults/overview': { body: { vaults, mirrorAvailable } },
    'GET /api/vaults/trash': { body: { vaults: trash, nodes: [] } },
    ...extra,
  });
  renderWithProviders(
    <ThemeProvider>
      <MemoryRouter initialEntries={['/settings/vaults']}>
        <AppRoutes />
        <LocationDisplay />
      </MemoryRouter>
    </ThemeProvider>,
  );
  return fetchMock;
}

function methodBodies(fetchMock: ReturnType<typeof mockFetch>, method: string): unknown[] {
  return fetchMock.mock.calls
    .filter((call) => (call[1] as RequestInit | undefined)?.method === method)
    .map((call) => (call[1] as RequestInit).body);
}

/** Paths called with `method`; fetch() without an explicit method is a GET. */
function paths(fetchMock: ReturnType<typeof mockFetch>, method: string): string[] {
  return fetchMock.mock.calls
    .filter((call) => ((call[1] as RequestInit | undefined)?.method ?? 'GET') === method)
    .map((call) => String(call[0]));
}

function mediumDate(iso: string): string {
  return new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(new Date(iso));
}

/** Opens the row menu of one table row. */
function openRowMenu(rowName: string): void {
  const row = screen.getByRole('row', { name: new RegExp(rowName) });
  fireEvent.click(within(row).getByRole('button', { name: 'Actions' }));
}

installCleanup();

describe('Settings > Vaults (card V6)', () => {
  it('shows the menu entry right after Backup for tenant admins only', async () => {
    renderVaults();
    // both links depend on a query (the backup probe), so wait for both
    const backup = await screen.findByRole('link', { name: 'Backup' });
    const vaults = await screen.findByRole('link', { name: 'Vaults' });
    const nav = screen.getByRole('navigation', { name: 'Settings' });
    const links: HTMLElement[] = [...nav.querySelectorAll('a')];
    expect(links.indexOf(vaults as HTMLElement)).toBe(links.indexOf(backup as HTMLElement) + 1);
    expect(vaults.getAttribute('href')).toBe('/settings/vaults');
  });

  it('members get no menu entry and a direct URL leaves the area', async () => {
    renderVaults({ role: 'user' });
    const nav = await screen.findByRole('navigation', { name: 'Settings' });
    expect([...nav.querySelectorAll('a')].map((link) => link.textContent)).not.toContain('Vaults');
    await waitFor(() => expect(locationSuffix()).toBe('/settings/appearance'));
  });

  it('with vaults off only the switch and its explanation are visible', async () => {
    renderVaults({ enabled: false });
    const switchButton = await screen.findByRole('switch', { name: 'Use vaults' });
    expect(switchButton.getAttribute('aria-checked')).toBe('false');
    expect(
      screen.getByRole('heading', { level: 2, name: 'Use vaults in the tenant «Demo»' }),
    ).toBeTruthy();
    expect(
      screen.getByText(
        'Off by default. When you turn it off, vaults are hidden and agents lose access. All files are kept.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText('Import folder')).toBeNull();
    expect(screen.queryByText('New vault')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('switching off asks first and PUTs only after the confirmation', async () => {
    const fetchMock = renderVaults();
    const switchButton = await screen.findByRole('switch', { name: 'Use vaults', checked: true });

    fireEvent.click(switchButton);
    expect(
      await screen.findByText(
        'Turn vaults off? Agents lose access to the files. All files are kept.',
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('switch', { name: 'Use vaults' })).toBeTruthy();
    expect(methodBodies(fetchMock, 'PUT')).toHaveLength(0);

    fireEvent.click(screen.getByRole('switch', { name: 'Use vaults' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(paths(fetchMock, 'PUT')).toContain('/api/tenant/settings'));
    expect(JSON.parse(String(methodBodies(fetchMock, 'PUT').at(-1)))).toEqual({
      vaultsEnabled: false,
    });
  });

  it('lists files, agents with the +n cap and the last change with author', async () => {
    renderVaults();
    await screen.findByRole('heading', { level: 1, name: 'Vaults' });

    expect(await screen.findByRole('columnheader', { name: 'Name' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Files' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Agents with access' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Last change' })).toBeTruthy();

    const engineering = screen.getByRole('row', { name: /Engineering/ });
    expect(within(engineering).getByText('70')).toBeTruthy();
    expect(within(engineering).getByText('Research agent, Writing agent')).toBeTruthy();
    expect(within(engineering).getByText(`Dec 22, 2026, by Research agent`)).toBeTruthy();

    const infra = screen.getByRole('row', { name: /Infrastructure/ });
    expect(within(infra).getByText('Writing agent, Build agent, Review agent')).toBeTruthy();
    expect(within(infra).getByText('+1')).toBeTruthy();
    expect(mediumDate(INFRA.lastChangeAt)).toBe('Dec 20, 2026');
  });

  it('shows the empty state when the tenant has no vault yet', async () => {
    renderVaults({ vaults: [] });
    expect(await screen.findByText('No vaults yet.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New vault' })).toBeTruthy();
  });

  it('creates a vault from the dialog with the name only', async () => {
    const fetchMock = renderVaults({ vaults: [] });
    fireEvent.click(await screen.findByRole('button', { name: 'New vault' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Research' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(paths(fetchMock, 'POST')).toContain('/api/vaults'));
    expect(JSON.parse(String(methodBodies(fetchMock, 'POST').at(-1)))).toEqual({
      name: 'Research',
    });
  });

  it('renames through the row menu', async () => {
    const fetchMock = renderVaults();
    await screen.findByRole('row', { name: /Engineering/ });
    openRowMenu('Engineering');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Eng' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(paths(fetchMock, 'PATCH')).toContain('/api/vaults/v1'));
    expect(JSON.parse(String(methodBodies(fetchMock, 'PATCH').at(-1)))).toEqual({ name: 'Eng' });
  });

  it('delete goes to the trash only after the confirmation', async () => {
    const fetchMock = renderVaults();
    await screen.findByRole('row', { name: /Engineering/ });
    openRowMenu('Engineering');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    expect(
      await screen.findByText(
        '“Engineering” moves to the vault trash. You can restore it there; agents lose access to its files in the meantime.',
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(paths(fetchMock, 'DELETE')).toHaveLength(0);

    openRowMenu('Engineering');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(paths(fetchMock, 'DELETE')).toContain('/api/vaults/v1'));
  });

  it('exports by asking the service and offering the archive for download', async () => {
    const createObjectURL = vi.fn(() => 'blob:archive');
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const fetchMock = renderVaults({
      extra: {
        'POST /api/vaults/export': {
          body: {
            filename: 'vault-v1.zip',
            bytes: 2048,
            files: 70,
            folders: 4,
            attachments: 0,
            skipped: 0,
            downloadUrl: `${window.location.origin}/downloads/vault-v1.zip`,
            expiresAt: 1766000000000,
          },
        },
        'GET /downloads/vault-v1.zip': { body: {} },
      },
    });

    await screen.findByRole('row', { name: /Engineering/ });
    openRowMenu('Engineering');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Export' }));
    await waitFor(() => expect(paths(fetchMock, 'POST')).toContain('/api/vaults/export'));
    await waitFor(() => expect(createObjectURL).toHaveBeenCalled());
    expect(paths(fetchMock, 'GET').some((path) => path.endsWith('/downloads/vault-v1.zip'))).toBe(
      true,
    );
  });

  it('manage access lists grants, changes a role and removes a principal', async () => {
    const fetchMock = renderVaults({
      extra: {
        'GET /api/permissions/vault/v1': {
          body: {
            grants: [
              {
                principalType: 'user',
                principalId: 'a1',
                principalName: 'Research agent',
                role: 'reader',
              },
            ],
            effectiveRole: 'admin',
          },
        },
        'GET /api/admin/users': {
          body: {
            users: [
              { id: 'a1', name: 'Research agent', email: 'research@example.com' },
              { id: 'a2', name: 'Writing agent', email: 'writing@example.com' },
            ],
          },
        },
        'GET /api/admin/groups': { body: { groups: [{ id: 'g1', name: 'Editors' }] } },
        'PUT /api/permissions/vault/v1': { body: {} },
        'DELETE /api/permissions/vault/v1/user/a1': { body: {} },
      },
    });

    await screen.findByRole('row', { name: /Engineering/ });
    openRowMenu('Engineering');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Manage access' }));

    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText(
        'Agents are users too: create an own user for every agent and give it a token under “MCP and API”.',
      ),
    ).toBeTruthy();
    // the granted principal is listed with its role, the add row offers the rest
    expect(await within(dialog).findByText('Research agent')).toBeTruthy();
    const roleSelect = (await within(dialog).findByLabelText(
      'Role — Research agent',
    )) as HTMLSelectElement;
    expect(roleSelect.value).toBe('reader');

    fireEvent.change(roleSelect, { target: { value: 'editor' } });
    await waitFor(() => expect(paths(fetchMock, 'PUT')).toContain('/api/permissions/vault/v1'));
    expect(JSON.parse(String(methodBodies(fetchMock, 'PUT').at(-1)))).toEqual({
      principalType: 'user',
      principalId: 'a1',
      role: 'editor',
    });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(paths(fetchMock, 'DELETE')).toContain('/api/permissions/vault/v1/user/a1'),
    );

    // the add row sends the chosen principal with the chosen role
    fireEvent.change(within(dialog).getByLabelText('User or group'), {
      target: { value: 'group:g1' },
    });
    fireEvent.change(within(dialog).getByLabelText('Role'), { target: { value: 'admin' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    await waitFor(() =>
      expect(JSON.parse(String(methodBodies(fetchMock, 'PUT').at(-1)))).toEqual({
        principalType: 'group',
        principalId: 'g1',
        role: 'admin',
      }),
    );
  });

  it('import runs the check first and shows its result', async () => {
    const fetchMock = renderVaults({
      extra: {
        'POST /api/vaults/import-check?conflict=skip': { body: CHECK_RESULT },
        'POST /api/vaults/import?conflict=skip': { body: { job_id: 'j1' } },
        'GET /api/vaults/import/j1': { body: JOB_DONE },
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Import folder' }));
    const dialog = await screen.findByRole('dialog');

    const zipInput = dialog.querySelector('.vaults-import__input') as HTMLInputElement;
    fireEvent.change(zipInput, {
      target: { files: [new File(['x'], 'notes.zip', { type: 'application/zip' })] },
    });
    expect(within(dialog).getByText(/notes\.zip/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Run check' }));
    expect(await within(dialog).findByText('12 files, 3 folders, 1 attachments')).toBeTruthy();
    expect(within(dialog).getByText('Names already taken: 4')).toBeTruthy();
    expect(within(dialog).getByText('Links that stay broken: 1')).toBeTruthy();
    await waitFor(() =>
      expect(paths(fetchMock, 'POST')).toContain('/api/vaults/import-check?conflict=skip'),
    );

    // after a clean check the same button starts the write run
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start import' }));
    expect(await within(dialog).findByRole('heading', { name: 'Report' })).toBeTruthy();
    // the report block (not the check summary) carries the write counters
    const grids = dialog.querySelectorAll('.vaults-import__counts');
    const report = grids[grids.length - 1] as HTMLElement;
    expect(within(report).getByText('Files: 12')).toBeTruthy();
    expect(within(report).getByText('Skipped: 2')).toBeTruthy();
    expect(within(dialog).getByText('Engineering/a.md')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Done' })).toBeTruthy();
    expect(paths(fetchMock, 'POST')).toContain('/api/vaults/import?conflict=skip');
    expect(paths(fetchMock, 'GET')).toContain('/api/vaults/import/j1');
  });

  it('import reports a failed check inside the dialog', async () => {
    renderVaults({
      extra: {
        'POST /api/vaults/import-check?conflict=skip': {
          status: 400,
          body: { error: { code: 'not_a_zip', message: 'The archive cannot be read.' } },
        },
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Import folder' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(dialog.querySelector('.vaults-import__input') as HTMLInputElement, {
      target: { files: [new File(['x'], 'notes.zip', { type: 'application/zip' })] },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Run check' }));
    expect(await within(dialog).findByText('The archive cannot be read.')).toBeTruthy();
    expect(within(dialog).queryByText(/files, .* folders/)).toBeNull();
  });

  it('the trash offers restore and purges only after confirming', async () => {
    const fetchMock = renderVaults({
      trash: [TRASH_ROW],
      extra: {
        'POST /api/vaults/v9/restore': { body: {} },
        'POST /api/vaults/v9/purge': { body: {} },
      },
    });
    expect(await screen.findByRole('heading', { level: 2, name: 'Trash' })).toBeTruthy();
    openRowMenu('Old vault');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Restore' }));
    await waitFor(() => expect(paths(fetchMock, 'POST')).toContain('/api/vaults/v9/restore'));

    openRowMenu('Old vault');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Purge' }));
    expect(await screen.findByText('Purges “Old vault” with all its files for good.')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Purge' }));
    await waitFor(() => expect(paths(fetchMock, 'POST')).toContain('/api/vaults/v9/purge'));
  });

  it('a failing purge stays open and shows the reason inside the dialog', async () => {
    const fetchMock = renderVaults({
      trash: [TRASH_ROW],
      extra: {
        'POST /api/vaults/v9/purge': {
          status: 500,
          body: { error: { code: 'storage_error', message: 'The vault folder is locked.' } },
        },
      },
    });
    expect(await screen.findByRole('heading', { level: 2, name: 'Trash' })).toBeTruthy();
    openRowMenu('Old vault');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Purge' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Purge' }));
    await waitFor(() => expect(paths(fetchMock, 'POST')).toContain('/api/vaults/v9/purge'));

    // the dialog did not close (it only closes onSuccess) and carries the
    // reason itself — behind the scrim the page-level ErrorNote is invisible
    const dialog = await screen.findByRole('dialog');
    expect(
      await within(dialog).findByText('The vault folder is locked.', { exact: false }),
    ).toBeTruthy();
    // and the user can retry from there
    expect(within(dialog).getByRole('button', { name: 'Purge' })).toBeTruthy();
  });
});

// card V12: the folder copy column lives in the same table
const MIRROR_ON = {
  ...ENGINEERING,
  mirror: {
    enabled: true,
    status: 'ok',
    lastCopyAt: '2026-12-22T10:00:00.000Z',
    lastError: null,
    foreignChanges: 2,
    replaced: [{ path: 'con.md', mirrored: '~con.md' }],
  },
};
const MIRROR_BAD = {
  ...INFRA,
  mirror: {
    enabled: true,
    status: 'error',
    lastCopyAt: null,
    lastError: 'folder contains foreign files and carries no Moniki marker',
    foreignChanges: 0,
    replaced: [],
  },
};

describe('Settings > Vaults folder copy (card V12)', () => {
  it('shows the switch and its state to instance admins and posts the toggle', async () => {
    const fetchMock = renderVaults({
      instanceAdmin: true,
      mirrorAvailable: true,
      vaults: [MIRROR_ON, MIRROR_BAD],
      extra: { 'POST /api/vaults/mirror': { body: { vaults: [], mirrorAvailable: true } } },
    });
    expect(await screen.findByText('Folder copy')).toBeTruthy();
    const row = screen.getByRole('row', { name: /Engineering/ });
    expect(within(row).getByRole('checkbox')).toBeTruthy();
    expect(within(row).getByText(/foreign changes overwritten: 2/)).toBeTruthy();
    expect(within(row).getByText(/names replaced: 1/)).toBeTruthy();
    const bad = screen.getByRole('row', { name: /Infrastructure/ });
    expect(within(bad).getByText(/Copy failed — folder contains foreign files/)).toBeTruthy();
    const box = within(screen.getByRole('row', { name: /Engineering/ })).getByRole('checkbox');
    fireEvent.click(box);
    await vi.waitFor(() => expect(paths(fetchMock, 'POST')).toContain('/api/vaults/mirror'));
    expect(methodBodies(fetchMock, 'POST')).toContainEqual(
      JSON.stringify({ vault: 'v1', enabled: false }),
    );
  });

  it('stays hidden for plain tenant admins and without a mirror directory', async () => {
    renderVaults({ vaults: [{ ...ENGINEERING, mirror: null }] });
    await screen.findByText('Engineering');
    expect(screen.queryByText('Folder copy')).toBeNull();
  });
});
