// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installCleanup, locationText, mockFetch, renderApp, scrolledIntoView } from './helpers';

installCleanup();

/**
 * Card V7: the left tree shows the areas "Spaces" and "Vaults" with a
 * divider between them; without vaults (switch off or no access) it looks
 * exactly like before. Vault rows sort folders-first and natural, `.md`
 * disappears from the name, protected folders carry the lock, readers lose
 * every write affordance, and a refused name shows its reason at the field.
 */

const org1 = '01927abf-0000-7000-8000-000000000001';
const prj1 = '01927abf-0000-7000-8000-000000000002';
const book1 = '01927abf-0000-7000-8000-000000000003';
const ch1 = '01927abf-0000-7000-8000-000000000004';
const pg1 = '01927abf-0000-7000-8000-000000000005';

const vault1 = '01927abf-0000-7000-8000-000000000010';
const folder1 = '01927abf-0000-7000-8000-000000000011';
const fileB10 = '01927abf-0000-7000-8000-000000000012';
const fileB2 = '01927abf-0000-7000-8000-000000000013';
const picPng = '01927abf-0000-7000-8000-000000000014';
const fileInner = '01927abf-0000-7000-8000-000000000015';
const docPdf = '01927abf-0000-7000-8000-000000000016';

const me = {
  user: { id: 'u-1', email: 'ada@example.com', name: 'Ada', isInstanceAdmin: false, locale: 'en' },
  tenant: { key: 'acme', name: 'Acme', role: 'admin' },
  tenants: [{ key: 'acme', name: 'Acme', role: 'admin' }],
};

/** The spaces fixtures of nav-tree.test.tsx, reduced to the book route —
 * the tree stays the tenant-rooted one, only the vault area is new. */
function baseStubs() {
  return {
    'GET /api/auth/me': { body: me },
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    'GET /api/tenant/settings': { body: { settings: { vaultsEnabled: true } } },
    [`GET /api/books/${book1}`]: {
      body: {
        id: book1,
        projectId: prj1,
        name: 'Handbuch',
        description: null,
        coverAttachmentId: null,
        isPublic: false,
        position: 1024,
        role: 'editor',
        chapterCount: 1,
        pageCount: 1,
      },
    },
    [`GET /api/projects/${prj1}`]: {
      body: {
        id: prj1,
        spaceId: org1,
        key: 'proj',
        name: 'Proj',
        description: null,
        position: 1024,
        role: 'admin',
      },
    },
    [`GET /api/spaces/${org1}`]: {
      body: {
        id: org1,
        key: 'acme-org',
        name: 'Org',
        description: null,
        position: 1024,
        role: 'admin',
      },
    },
    [`GET /api/books/${book1}/chapters`]: { body: { chapters: [] } },
    'GET /api/tree?rootType=tenant&depth=2': {
      body: {
        nodes: [
          {
            type: 'space',
            id: org1,
            title: 'Org',
            position: 1024,
            hasChildren: true,
            children: [
              { type: 'project', id: prj1, title: 'Proj', position: 1024, hasChildren: true },
            ],
          },
        ],
      },
    },
    [`GET /api/tree?rootType=project&rootId=${prj1}&depth=2`]: {
      body: {
        nodes: [
          {
            type: 'project',
            id: prj1,
            title: 'Proj',
            position: 1024,
            hasChildren: true,
            children: [
              { type: 'book', id: book1, title: 'Handbuch', position: 1024, hasChildren: true },
            ],
          },
        ],
      },
    },
    [`GET /api/tree?rootType=book&rootId=${book1}&depth=2`]: {
      body: {
        nodes: [
          {
            type: 'book',
            id: book1,
            title: 'Handbuch',
            position: 1024,
            hasChildren: true,
            children: [
              { type: 'chapter', id: ch1, title: 'Chapter One', position: 1024, hasChildren: true },
              {
                type: 'page',
                id: pg1,
                title: 'Release Notes',
                position: 2048,
                hasChildren: false,
                status: 'published',
              },
            ],
          },
        ],
      },
    },
  };
}

function vaultList(role: 'admin' | 'editor' | 'reader') {
  return {
    vaults: [{ id: vault1, key: 'docs', name: 'Dokumente', position: 1024, role }],
  };
}

// Flat `vaults.tree` shape; the protected "Specs" folder holds one file, so
// the protection chain and the auto-expand of a routed node can be probed.
function vaultTree() {
  const base = {
    protected: false,
    version: 1,
    contentHash: null,
    mime: null,
    size: null,
    updatedAt: 1,
  };
  return {
    vault: { id: vault1, key: 'docs', name: 'Dokumente', position: 1024 },
    nodes: [
      {
        id: folder1,
        parentId: null,
        kind: 'folder',
        name: 'Specs',
        path: 'Specs',
        protected: true,
        mime: null,
        size: null,
        version: 1,
        contentHash: null,
        updatedAt: 1,
      },
      {
        id: fileB10,
        parentId: null,
        kind: 'file',
        name: 'b10.md',
        path: 'b10.md',
        ...base,
      },
      {
        id: fileB2,
        parentId: null,
        kind: 'file',
        name: 'b2.md',
        path: 'b2.md',
        ...base,
      },
      {
        id: picPng,
        parentId: null,
        kind: 'attachment',
        name: 'pic.png',
        path: 'pic.png',
        protected: false,
        version: 1,
        contentHash: null,
        mime: 'image/png',
        size: 120,
        updatedAt: 1,
      },
      {
        id: fileInner,
        parentId: folder1,
        kind: 'file',
        name: 'inner.md',
        path: 'Specs/inner.md',
        protected: false,
        version: 1,
        contentHash: null,
        mime: null,
        size: null,
        updatedAt: 1,
      },
    ],
  };
}

const vaultStubs = {
  'GET /api/vaults': { body: vaultList('admin') },
  [`GET /api/vaults/${vault1}/tree`]: { body: vaultTree() },
};

async function vaultArea(): Promise<HTMLElement> {
  await waitFor(() => expect(document.querySelector('.vault-tree')).not.toBeNull());
  const area = document.querySelector<HTMLElement>('.vault-tree');
  if (area === null) {
    throw new Error('vault area missing');
  }
  return area;
}

/** Opens the first vault branch and waits for its rows. */
async function openVault(): Promise<HTMLElement> {
  const area = await vaultArea();
  const toggle = within(area).getByRole('button', { name: 'Expand' });
  fireEvent.click(toggle);
  await within(area).findByText('Specs');
  return area;
}

describe('vault areas in the tree (card V7)', () => {
  it('shows the Spaces and Vaults areas with a divider between them', async () => {
    mockFetch({ ...baseStubs(), ...vaultStubs });
    renderApp(`/t/acme/b/${book1}`);
    await screen.findByText('Release Notes');
    const headers = screen.getAllByText('Spaces');
    expect(headers.length).toBe(1);
    expect(screen.getByText('Vaults')).toBeTruthy();
    expect(document.querySelector('.tree-divider')).not.toBeNull();
    // The plain NAVIGATION header of the pre-V7 tree is gone.
    expect(screen.queryByText('Navigation')).toBeNull();
    // The spaces keep their tenant-admin "+" and the vaults area has its own.
    expect(screen.getByRole('button', { name: 'New space' })).toBeTruthy();
    expect(
      await within(await vaultArea()).findByRole('button', { name: 'New vault' }),
    ).toBeTruthy();
  });

  it('hides both areas and the divider when vaults are switched off', async () => {
    const fetchMock = mockFetch({
      ...baseStubs(),
      'GET /api/tenant/settings': { body: { settings: { vaultsEnabled: false } } },
    });
    renderApp(`/t/acme/b/${book1}`);
    await screen.findByText('Release Notes');
    // Exactly the pre-V7 look: heading Navigation, no divider, no vault area.
    expect(screen.getByText('Navigation')).toBeTruthy();
    expect(screen.queryByText('Vaults')).toBeNull();
    expect(document.querySelector('.tree-divider')).toBeNull();
    expect(document.querySelector('.vault-tree')).toBeNull();
    // With the switch off the tree makes no /api/vaults request at all — a
    // 403 on every page would log into the browser console (the reason the
    // flag is read from tenantSettings.get instead of probed via the list).
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/vaults'))).toBe(false);
  });

  it('sorts folders first and files natural, without the .md extension', async () => {
    mockFetch({ ...baseStubs(), ...vaultStubs });
    renderApp(`/t/acme/b/${book1}`);
    await screen.findByText('Release Notes');
    const area = await openVault();
    const rows = Array.from(area.querySelectorAll<HTMLElement>('.tree-row[data-node-id]'));
    expect(rows.map((row) => row.dataset.nodeId)).toEqual([
      vault1,
      folder1,
      fileB2,
      fileB10,
      picPng,
    ]);
    // ".md" is storage detail — the row shows the name without it; the
    // attachment keeps its extension.
    expect(within(area).getByText('b2')).toBeTruthy();
    expect(within(area).queryByText('b2.md')).toBeNull();
    expect(within(area).getByText('pic.png')).toBeTruthy();
  });

  it('marks protected folders with the lock badge', async () => {
    mockFetch({ ...baseStubs(), ...vaultStubs });
    renderApp(`/t/acme/b/${book1}`);
    await screen.findByText('Release Notes');
    const area = await openVault();
    const folderRow = area.querySelector<HTMLElement>(`.tree-row[data-node-id="${folder1}"]`);
    expect(folderRow?.querySelector('[aria-label="Protected"]')).not.toBeNull();
    const fileRow = area.querySelector<HTMLElement>(`.tree-row[data-node-id="${fileB2}"]`);
    expect(fileRow?.querySelector('[aria-label="Protected"]')).toBeNull();
  });

  it('readers see no create and no actions affordance', async () => {
    mockFetch({
      ...baseStubs(),
      ...vaultStubs,
      'GET /api/vaults': { body: vaultList('reader') },
    });
    renderApp(`/t/acme/b/${book1}`);
    await screen.findByText('Release Notes');
    const area = await openVault();
    // Only the ROW affordances are role-gated — the area header's tenant
    // admin "+" (New vault) belongs to the tenant role, not the vault role.
    expect(area.querySelector('.tree-row .tree-add')).toBeNull();
    expect(area.querySelector('.tree-row .tree-more')).toBeNull();
  });

  it('shows the refusal of a taken name right at the inline field', async () => {
    const fetchMock = mockFetch({
      ...baseStubs(),
      ...vaultStubs,
      [`POST /api/vaults/${vault1}/files`]: {
        status: 409,
        body: {
          error: { code: 'name_taken', message: 'A folder or file with this name already exists.' },
        },
      },
    });
    renderApp(`/t/acme/b/${book1}`);
    await screen.findByText('Release Notes');
    const area = await openVault();
    const vaultRow = area.querySelector<HTMLElement>(`.tree-row[data-node-id="${vault1}"]`);
    if (vaultRow === null) {
      throw new Error('vault row missing');
    }
    fireEvent.click(within(vaultRow).getByRole('button', { name: 'New in Dokumente' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New file' }));
    const input = await screen.findByLabelText('New file', { selector: 'input' });
    fireEvent.change(input, { target: { value: 'b2' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect((await screen.findByRole('alert')).textContent).toContain(
      'A folder or file with this name already exists.',
    );
    // Files are always sent with the .md extension (spec 13 §2).
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([, init]) => init?.method === 'POST' && String(init.body ?? '').includes('"b2.md"'),
        ),
      ).toBe(true),
    );
  });

  it('opens the routed vault file and marks its row', async () => {
    mockFetch({
      ...baseStubs(),
      ...vaultStubs,
      [`GET /api/vaults/${vault1}/files/${fileInner}`]: {
        body: {
          id: fileInner,
          parentId: folder1,
          kind: 'file',
          name: 'inner.md',
          path: 'Specs/inner.md',
          protected: false,
          content: 'Hello vault.',
          contentHash: '0'.repeat(64),
          version: 1,
          updatedAt: 1,
        },
      },
    });
    renderApp(`/t/acme/v/${vault1}/${fileInner}`);
    await within(await vaultArea()).findByText('Specs');
    // The chain down to the routed node is open and its row is current.
    const inner = await within(await vaultArea()).findByText('inner');
    const row = inner.closest<HTMLElement>('.tree-row');
    expect(row?.classList.contains('is-current')).toBe(true);
    // Like the spaces rows, aria-current rides on the row's link.
    expect(row?.querySelector('.tree-link')?.getAttribute('aria-current')).toBe('page');
    expect(scrolledIntoView.some((el) => el === row)).toBe(true);
    // And the viewer page shows the stored text read-only (until card V8).
    expect(await screen.findByText('Hello vault.')).toBeTruthy();
  });

  it('downloads a non-image attachment on click and links an image to the viewer', async () => {
    const tree = vaultTree();
    mockFetch({
      ...baseStubs(),
      'GET /api/vaults': { body: vaultList('admin') },
      [`GET /api/vaults/${vault1}/tree`]: {
        body: {
          ...tree,
          nodes: [
            ...tree.nodes,
            {
              id: docPdf,
              parentId: null,
              kind: 'attachment',
              name: 'report.pdf',
              path: 'report.pdf',
              protected: false,
              version: 1,
              contentHash: null,
              mime: 'application/pdf',
              size: 500,
              updatedAt: 1,
            },
          ],
        },
      },
    });
    renderApp(`/t/acme/b/${book1}`);
    await screen.findByText('Release Notes');
    const area = await openVault();
    // Point 6: the non-image row is a plain download anchor, not a router
    // link — one click fetches the bytes, no viewer page in between.
    const pdfLabel = area
      .querySelector<HTMLElement>(`.tree-row[data-node-id="${docPdf}"]`)
      ?.querySelector<HTMLAnchorElement>('.tree-link');
    expect(pdfLabel?.tagName).toBe('A');
    expect(pdfLabel?.getAttribute('href')).toBe(`/api/vaults/${vault1}/attachments/${docPdf}`);
    expect(pdfLabel?.getAttribute('download')).toBe('report.pdf');
    // With write permission the click is held against the double click, so
    // its default is prevented and the SPA stays put; the download itself
    // fires from the grace timer, never as a navigation.
    expect(fireEvent.click(pdfLabel!)).toBe(false);
    expect(locationText()).toBe(`/t/acme/b/${book1}`);
    // ...while the double click opens the inline rename instead (spec 10 §2).
    fireEvent.dblClick(pdfLabel!);
    expect(await screen.findByLabelText('Rename', { selector: 'input' })).toBeTruthy();
    // Images keep their viewer route.
    const picLabel = area
      .querySelector<HTMLElement>(`.tree-row[data-node-id="${picPng}"]`)
      ?.querySelector<HTMLAnchorElement>('.tree-link');
    expect(picLabel?.getAttribute('href')).toBe(`/t/acme/v/${vault1}/${picPng}`);
    fireEvent.click(picLabel!);
    expect(locationText()).toBe(`/t/acme/v/${vault1}/${picPng}`);
  });

  it('hands readers the download anchor without the rename branch', async () => {
    const tree = vaultTree();
    mockFetch({
      ...baseStubs(),
      'GET /api/vaults': { body: vaultList('reader') },
      [`GET /api/vaults/${vault1}/tree`]: {
        body: {
          ...tree,
          nodes: [
            ...tree.nodes,
            {
              id: docPdf,
              parentId: null,
              kind: 'attachment',
              name: 'report.pdf',
              path: 'report.pdf',
              protected: false,
              version: 1,
              contentHash: null,
              mime: 'application/pdf',
              size: 500,
              updatedAt: 1,
            },
          ],
        },
      },
    });
    renderApp(`/t/acme/b/${book1}`);
    await screen.findByText('Release Notes');
    const area = await openVault();
    const pdfLabel = area
      .querySelector<HTMLElement>(`.tree-row[data-node-id="${docPdf}"]`)
      ?.querySelector<HTMLAnchorElement>('.tree-link');
    expect(pdfLabel?.getAttribute('download')).toBe('report.pdf');
    // No write permission: the click is purely native (nothing prevented),
    // and the double click opens no rename field.
    fireEvent.dblClick(pdfLabel!);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByLabelText('Rename', { selector: 'input' })).toBeNull();
  });
});
