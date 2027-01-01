// @vitest-environment jsdom
/** i18n-ignore */
/**
 * Card BR3 (spec 11 section 11, spec 10): the «Backup» settings page in the
 * browser. Menu visibility follows the access probe; the picker drills the
 * tenant tree with plain mouse clicks; the download streams through the
 * shared fetch path and lands as a browser download; the restore walks
 * validate → confirm-by-name → polling → result with the pre-restore
 * location. Validation failures appear as plain words.
 */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderApp, installCleanup } from './helpers';

interface Stub {
  status?: number;
  body?: unknown;
  raw?: () => Response;
}

const calls: string[] = [];
const bodies: Record<string, unknown> = {};
const stubs: Record<string, Stub> = {};

function stub(method: string, path: string, value: Stub): void {
  stubs[`${method} ${path}`] = value;
}

function json(body: unknown, status = 200): Stub {
  return { status, body };
}

beforeEach(() => {
  calls.length = 0;
  for (const key of Object.keys(stubs)) {
    delete stubs[key];
  }
  for (const key of Object.keys(bodies)) {
    delete bodies[key];
  }
  // i18n uses localStorage for the language; keep it deterministic.
  window.localStorage.clear();
});

installCleanup();

afterEach(() => {
  delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
  vi.restoreAllMocks();
});

beforeEach(() => {
  const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    // All application calls are same-origin absolute paths — no base needed.
    const [pathname = '', search = ''] = url.split('?');
    const method = init?.method ?? 'GET';
    const key = `${method} ${pathname}`;
    calls.push(`${key}${search ? `?${search}` : ''}`);
    if (init?.body !== undefined && typeof init.body === 'string') {
      bodies[key] = JSON.parse(init.body);
    }
    const entry = stubs[key];
    if (entry === undefined) {
      throw new Error(`backup test: unexpected ${key}${search ? `?${search}` : ''}`);
    }
    if (entry.raw !== undefined) {
      return entry.raw();
    }
    return new Response(entry.body === undefined ? '' : JSON.stringify(entry.body), {
      status: entry.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchStub);
});

const ME = {
  user: { id: 'u2', email: 'editor@acme.example', name: 'Ed', isInstanceAdmin: false },
  tenant: { key: 'acme', name: 'Acme', role: 'user' },
  tenants: [{ key: 'acme', name: 'Acme', role: 'user' }],
};

const NODE_ACCESS = {
  instance: false,
  tenant: false,
  all: false,
  // What the real probe answers for a user administering org1: the whole
  // administered subtree (the server flattens the inheritance).
  nodes: [
    { type: 'space', id: 'o1', name: 'Org One' },
    { type: 'project', id: 'p1', name: 'Proj One' },
    { type: 'book', id: 'b1', name: 'Book One' },
  ],
  tenant_id: 't1',
  tenant_name: 'Acme',
};

const NO_ACCESS = { ...NODE_ACCESS, nodes: [] };

function stubCommon(access: unknown): void {
  stub('GET', '/api/auth/me', json(ME));
  stub('GET', '/api/backup/access', json(access));
}

async function mountBackupPage(): Promise<void> {
  renderApp('/settings/backup');
  await screen.findByText('Scope');
}

async function openBookScope(): Promise<void> {
  await mountBackupPage();
  fireEvent.click(await screen.findByRole('button', { name: 'Org One — expand' }));
  await screen.findByText('Proj One');
  fireEvent.click(screen.getByRole('button', { name: 'Proj One — expand' }));
  await screen.findByText('Book One');
  fireEvent.click(screen.getByRole('button', { name: 'Book One' }));
  await screen.findByText('Download backup');
}

function stubTree(): void {
  stub('GET', '/api/spaces', json({ spaces: [{ id: 'o1', name: 'Org One' }] }));
  stub('GET', '/api/spaces/o1/projects', json({ projects: [{ id: 'p1', name: 'Proj One' }] }));
  stub('GET', '/api/projects/p1/books', json({ books: [{ id: 'b1', name: 'Book One' }] }));
}

describe('menu visibility', () => {
  it('shows the Backup entry for a member who administers one scope', async () => {
    stubCommon(NODE_ACCESS);
    renderApp('/settings');
    const item = await screen.findByText('Backup');
    fireEvent.click(item);
    await waitFor(() =>
      expect(document.querySelector('[data-testid="location"]')?.textContent).toBe(
        '/settings/backup',
      ),
    );
  });

  it('hides the Backup entry for a member without any admin grant', async () => {
    stubCommon(NO_ACCESS);
    renderApp('/settings');
    await screen.findByText('Appearance');
    expect(screen.queryByText('Backup')).toBeNull();
  });
});

describe('scope picker', () => {
  beforeEach(() => {
    stubCommon(NODE_ACCESS);
    stubTree();
  });

  it('drills org → project → book with mouse clicks only and selects the book', async () => {
    // Card B2 console standard: the normal selection path must not emit
    // console errors (the panels used to share one React key).
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await openBookScope();
    // The instance row stays hidden without the instance flag.
    expect(screen.queryByText('Entire instance')).toBeNull();
    expect(screen.getByRole('button', { name: 'Book One' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(screen.getAllByText('Acme › Org One › Proj One › Book One').length).toBeGreaterThan(0);
    expect(consoleError.mock.calls.map((call) => String(call[0])).join('\n')).toBe('');
  });
});

describe('vault leaves (card V11)', () => {
  it('shows the Backup entry and the vault row for a vault admin without node scopes', async () => {
    const vaultAccess = {
      instance: false,
      tenant: false,
      all: false,
      nodes: [],
      // Card V11: the probe lists the caller's backupable vaults even when
      // no space/project/book scope is administered.
      vaults: [{ id: 'v1', name: 'Team Vault' }],
      tenant_id: 't1',
      tenant_name: 'Acme',
    };
    stubCommon(vaultAccess);
    renderApp('/settings');
    fireEvent.click(await screen.findByText('Backup'));
    await screen.findByText('Scope');
    const vaultRow = await screen.findByRole('button', { name: 'Team Vault' });
    fireEvent.click(vaultRow);
    expect(vaultRow.getAttribute('aria-pressed')).toBe('true');
    await screen.findByText('Download backup');
  });
});

describe('download', () => {
  beforeEach(() => {
    stubCommon(NODE_ACCESS);
    stubTree();
  });

  it('streams the export and hands the browser a zip download', async () => {
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    stub('GET', '/api/backup/export', {
      raw: () =>
        new Response(zipBytes, {
          status: 200,
          headers: {
            'content-disposition': 'attachment; filename="moniki-backup-book-Book One.zip"',
            'content-type': 'application/zip',
          },
        }),
    });
    const createObjectURL = vi.fn(() => 'blob:backup');
    const revokeObjectURL = vi.fn();
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = createObjectURL;
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = revokeObjectURL;
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this);
    });

    await openBookScope();
    fireEvent.click(screen.getByRole('button', { name: 'Download backup' }));

    await screen.findByText(/^Saved as /);
    expect(calls).toContain('GET /api/backup/export?scope_type=book&scope_id=b1');
    expect(clicked).toHaveLength(1);
    expect(clicked[0]?.getAttribute('download')).toBe('moniki-backup-book-Book One.zip');
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:backup');
  });
});

describe('restore', () => {
  const VALIDATE_OK = {
    upload_id: 'up-1',
    // The server echoes the canonical archive name, not the upload name.
    filename: 'moniki-backup-book-book-one-20261221T120000Z.zip',
    summary: {
      format_version: 1,
      moniki_version: '0.1.71',
      created_at: '2026-12-20T18:00:00.123Z',
      scope: { type: 'book', id: 'b1', name: 'Book One', path: [] },
      entities: { books: 1, chapters: 2, pages: 3, page_versions: 9, comments: 4 },
      attachment_files: 5,
      attachment_bytes: 2_621_440,
    },
    replacement: { target_name: 'Book One', target_path: ['Book One'], parent_missing: false },
  };

  beforeEach(() => {
    stubCommon(NODE_ACCESS);
    stubTree();
  });

  function uploadBackupZip(): void {
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'my-backup.zip', {
      type: 'application/zip',
    });
    fireEvent.change(input, { target: { files: [file] } });
  }

  it('walks summary → warning → typed confirm → progress → result with pre-restore file', async () => {
    stub('POST', '/api/backup/validate', json(VALIDATE_OK));
    stub('POST', '/api/backup/restore', json({ job_id: 'j1' }, 202));
    let statusCalls = 0;
    stub('GET', '/api/backup/restore/j1', {
      raw: () => {
        statusCalls += 1;
        const body =
          statusCalls === 1
            ? {
                job_id: 'j1',
                status: 'running',
                stage: 'replacing',
                counts: null,
                pre_restore_backup: null,
                pre_restore_path: null,
                error: null,
                created_at: 'x',
                updated_at: 'x',
              }
            : {
                job_id: 'j1',
                status: 'succeeded',
                stage: 'done',
                counts: { ...VALIDATE_OK.summary.entities, users_created: 0, groups_created: 0 },
                pre_restore_backup: 'moniki-backup-pre-restore-book-Book-One.zip',
                // The server derives this from its own data directory — the
                // UI must show exactly this value, never a fixed /data path.
                pre_restore_path:
                  '/srv/moniki/data/backups/pre-restore/moniki-backup-pre-restore-book-Book-One.zip',
                error: null,
                created_at: 'x',
                updated_at: 'x',
              };
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    await openBookScope();
    uploadBackupZip();

    // Summary with counts, attachments and the replacement warning. The
    // timestamp itself is locale/timezone-formatted — only assert the file
    // name lead-in. The archive's Moniki version and format_version are
    // demanded by spec 11 section 11 point 3.
    await screen.findByText(/^moniki-backup-book-book-one-.*\.zip — /);
    screen.getByText('Archive format version 1 — Created with Moniki 0.1.71');
    screen.getByText(
      'Everything under Acme › Org One › Proj One › Book One will be deleted and replaced by the archive.',
    );
    screen.getByText('4'); // comments count is visible
    screen.getByText('Attachments: 2.5 MB');

    // The restore stays locked until the exact target name is typed.
    const restoreButton = screen.getByRole('button', { name: 'Restore' });
    fireEvent.change(screen.getByPlaceholderText('Book One'), {
      target: { value: 'Book Two' },
    });
    expect((restoreButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText('Book One'), {
      target: { value: 'Book One' },
    });
    expect((restoreButton as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(restoreButton);
    await screen.findByText('Replacing the content…');
    await screen.findByText('Restore finished — the content was replaced.', undefined, {
      timeout: 5000,
    });
    screen.getByText(
      'The previous state was saved as /srv/moniki/data/backups/pre-restore/moniki-backup-pre-restore-book-Book-One.zip.',
    );
    expect(statusCalls).toBeGreaterThanOrEqual(2);
    expect(bodies['POST /api/backup/restore']).toEqual({
      upload_id: 'up-1',
      scope_type: 'book',
      scope_id: 'b1',
      confirm: 'Book One',
    });
  });

  it('shows plain-word validation failures for a corrupt upload', async () => {
    stub('POST', '/api/backup/validate', {
      status: 400,
      body: {
        error: {
          code: 'validation_error',
          message: 'Validation failed',
          details: [{ path: 'zip/manifest.json', message: 'The archive has no manifest.json.' }],
        },
      },
    });
    await openBookScope();
    uploadBackupZip();
    await screen.findByText('The archive has no manifest.json.');
    expect(screen.queryByText('Validation failed')).toBeNull();
  });
});
