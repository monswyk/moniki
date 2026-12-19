// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installCleanup, mockFetch, renderApp } from './helpers';

installCleanup();

/**
 * Card 18b: context menu on tree rows (role-filtered entries), inline
 * rename, move dialog with the move-rule-filtered picker, delete confirm
 * with the descendant count, and the Alt+arrow keyboard moves — all driven
 * through the real book-route tree so the row context (parent, siblings,
 * grandparent) comes from the actual wiring.
 */

// Entity ids are UUIDv7 (36 characters); fixtures must respect the length.
const org1 = '01927abf-0000-7000-8000-000000000001';
const prj1 = '01927abf-0000-7000-8000-000000000002';
const book1 = '01927abf-0000-7000-8000-000000000003';
const ch1 = '01927abf-0000-7000-8000-000000000004';
const pg1 = '01927abf-0000-7000-8000-000000000005'; // top-level page "Alpha Page"
const pg2 = '01927abf-0000-7000-8000-000000000006'; // top-level page "Beta Page"
const pg9 = '01927abf-0000-7000-8000-000000000009'; // nested page "Child Page"

const me = {
  user: { id: 'u-1', email: 'ada@example.com', name: 'Ada', isInstanceAdmin: false, locale: 'en' },
  tenant: { key: 'acme', name: 'Acme', role: 'admin' },
  tenants: [{ key: 'acme', name: 'Acme', role: 'admin' }],
};

const chapterChild = {
  type: 'page',
  id: pg9,
  title: 'Child Page',
  position: 1024,
  hasChildren: false,
  status: 'published',
};

// Root-wrapped shape (tree.get contract, pinned in tests/server): a
// non-tenant root answers as nodes[0] with its children nested.
const bookTree = {
  nodes: [
    {
      type: 'book',
      id: book1,
      title: 'Handbuch',
      position: 1024,
      hasChildren: true,
      children: [
        {
          type: 'chapter',
          id: ch1,
          title: 'Chapter One',
          position: 1024,
          hasChildren: true,
          children: [chapterChild],
        },
        {
          type: 'page',
          id: pg1,
          title: 'Alpha Page',
          position: 2048,
          hasChildren: false,
          status: 'published',
        },
        {
          type: 'page',
          id: pg2,
          title: 'Beta Page',
          position: 3072,
          hasChildren: false,
          status: 'published',
        },
      ],
    },
  ],
};

const chapterTree = {
  nodes: [
    {
      type: 'chapter',
      id: ch1,
      title: 'Chapter One',
      position: 1024,
      hasChildren: true,
      children: [chapterChild],
    },
  ],
};

// The move picker loads the whole tenant tree at depth 10; the tree itself
// starts at the tenant root and walks down one lazy payload per expansion.
const tenantTree = {
  nodes: [
    {
      type: 'organization',
      id: org1,
      title: 'Org',
      position: 1024,
      hasChildren: true,
      children: [
        {
          type: 'project',
          id: prj1,
          title: 'Proj',
          position: 1024,
          hasChildren: true,
          children: [
            {
              type: 'book',
              id: book1,
              title: 'Handbuch',
              position: 1024,
              hasChildren: true,
              children: [
                {
                  type: 'chapter',
                  id: ch1,
                  title: 'Chapter One',
                  position: 1024,
                  hasChildren: true,
                  children: [chapterChild],
                },
                { type: 'page', id: pg1, title: 'Alpha Page', position: 2048, hasChildren: false },
                { type: 'page', id: pg2, title: 'Beta Page', position: 3072, hasChildren: false },
              ],
            },
          ],
        },
      ],
    },
  ],
};

// Nav root payload (depth 2, server shape): organization rows with their
// projects nested inside; the book arrives with the project's lazy payload.
const tenantDepth2 = {
  nodes: [
    {
      type: 'organization',
      id: org1,
      title: 'Org',
      position: 1024,
      hasChildren: true,
      children: [{ type: 'project', id: prj1, title: 'Proj', position: 1024, hasChildren: true }],
    },
  ],
};

const projectDepth2 = {
  nodes: [
    {
      type: 'project',
      id: prj1,
      title: 'Proj',
      position: 1024,
      hasChildren: true,
      children: [{ type: 'book', id: book1, title: 'Handbuch', position: 1024, hasChildren: true }],
    },
  ],
};

function bookStubs(bookRole: string) {
  return {
    'GET /api/auth/me': { body: me },
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    [`GET /api/books/${book1}`]: {
      body: {
        id: book1,
        projectId: prj1,
        name: 'Handbuch',
        description: null,
        coverAttachmentId: null,
        isPublic: false,
        position: 1024,
        role: bookRole,
        chapterCount: 1,
        pageCount: 2,
      },
    },
    [`GET /api/projects/${prj1}`]: {
      body: {
        id: prj1,
        organizationId: org1,
        key: 'proj',
        name: 'Proj',
        description: null,
        position: 1024,
        role: 'admin',
      },
    },
    [`GET /api/organizations/${org1}`]: {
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
    'GET /api/tree?rootType=tenant&depth=2': { body: tenantDepth2 },
    [`GET /api/tree?rootType=project&rootId=${prj1}&depth=2`]: { body: projectDepth2 },
    [`GET /api/tree?rootType=book&rootId=${book1}&depth=2`]: { body: bookTree },
    [`GET /api/tree?rootType=chapter&rootId=${ch1}&depth=2`]: { body: chapterTree },
    // Delete confirm walks the subtree at the maximum depth.
    [`GET /api/tree?rootType=chapter&rootId=${ch1}&depth=10`]: { body: chapterTree },
    [`GET /api/tree?rootType=page&rootId=${pg1}&depth=10`]: {
      body: {
        nodes: [{ type: 'page', id: pg1, title: 'Alpha Page', position: 2048, hasChildren: false }],
      },
    },
    // Move picker.
    'GET /api/tree?rootType=tenant&depth=10': { body: tenantTree },
  };
}

function treeElement(): HTMLElement {
  const element = document.querySelector<HTMLElement>('.nav-tree');
  if (element === null) {
    throw new Error('tree container missing');
  }
  return element;
}

async function treeReady(): Promise<HTMLElement> {
  await waitFor(() => expect(document.querySelector('.nav-tree ul.tree')).not.toBeNull());
  return treeElement();
}

function rowOf(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.tree-row[data-node-id="${id}"]`);
  if (el === null) {
    throw new Error(`row ${id} not rendered`);
  }
  return el;
}

/** Right-clicks a row and waits for the menu to open. */
async function openRowMenu(id: string): Promise<HTMLElement> {
  fireEvent.contextMenu(rowOf(id), { clientX: 40, clientY: 120 });
  const menu = await screen.findByRole('menu');
  return menu;
}

function postedBodies(
  fetchMock: ReturnType<typeof mockFetch>,
  method: string,
  url: string,
): unknown[] {
  return fetchMock.mock.calls
    .filter((call) => (call[1]?.method ?? 'GET') === method && String(call[0]) === url)
    .map((call) => JSON.parse(String(call[1]?.body)));
}

/** One overview tile of the content area (not the sidebar row). */
function tileOf(title: string): HTMLElement {
  const tile = [...document.querySelectorAll<HTMLElement>('.overview li')].find(
    (el) => el.querySelector('.item-title')?.textContent === title,
  );
  if (tile === undefined) {
    throw new Error(`tile "${title}" not rendered`);
  }
  return tile;
}

function countCalls(fetchMock: ReturnType<typeof mockFetch>, method: string): number {
  return fetchMock.mock.calls.filter((call) => (call[1]?.method ?? 'GET') === method).length;
}

async function focusRow(id: string): Promise<HTMLElement> {
  const link = rowOf(id).querySelector<HTMLElement>('.tree-link');
  if (link === null) {
    throw new Error(`row ${id} has no link`);
  }
  link.focus();
  return treeElement();
}

/** Moves the menu focus to a submenu parent and returns its opened items. */
async function openSubmenu(menu: HTMLElement, label: string): Promise<void> {
  fireEvent.click(within(menu).getByRole('menuitem', { name: label }));
}

describe('context menu (card 18b)', () => {
  it('offers all four entries to an editor of a page row', async () => {
    mockFetch(bookStubs('editor'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Beta Page');

    const menu = await openRowMenu(pg2);
    const items = within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent);
    expect(items).toEqual(['New', 'Rename', 'Move', 'Delete']);
  });

  it('hides every trigger from a reader and opens no menu on right-click', async () => {
    mockFetch(bookStubs('reader'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Beta Page');

    expect(rowOf(pg2).querySelector('.tree-more')).toBeNull();
    fireEvent.contextMenu(rowOf(pg2), { clientX: 40, clientY: 120 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens the New submenu and starts the inline draft, not a dialog', async () => {
    mockFetch(bookStubs('editor'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Beta Page');

    const menu = await openRowMenu(pg2);
    await openSubmenu(menu, 'New');
    const item = await screen.findByRole('menuitem', { name: 'New sub-page' });
    fireEvent.click(item);
    // Card L5 (spec 10 §2/§7): no create dialog — the menu item opens the
    // inline draft row with the i18n default name prefilled.
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
    const input = await waitFor(() => {
      const field = screen.getByRole('textbox', { name: 'New sub-page' });
      if (!(field instanceof HTMLInputElement)) {
        throw new Error('draft is not an input');
      }
      return field;
    });
    expect(input.value).toBe('New sub-page');
  });

  it('reaches the menu from the keyboard with Shift+F10', async () => {
    mockFetch(bookStubs('editor'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Beta Page');

    const treeEl = await focusRow(pg2);
    fireEvent.keyDown(treeEl, { key: 'F10', shiftKey: true });
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: 'Rename' })).toBeTruthy();
    // Escape closes and focus returns to the row link.
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(document.activeElement).toBe(rowOf(pg2).querySelector('.tree-link'));
  });

  it('moves focus onto the first submenu item on ArrowRight over New', async () => {
    mockFetch(bookStubs('editor'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Beta Page');

    const menu = await openRowMenu(pg2);
    within(menu).getByRole('menuitem', { name: 'New' }).focus();
    fireEvent.keyDown(menu, { key: 'ArrowRight' });
    // The submenu mounts with the state update; focus must land on its
    // first item in the same interaction (ARIA APG submenu behaviour).
    await waitFor(() => expect(document.activeElement?.textContent).toBe('New sub-page'));
  });
});

describe('inline rename (card 18b)', () => {
  it('saves on Enter with the trimmed title', async () => {
    const fetchMock = mockFetch({
      ...bookStubs('editor'),
      [`PATCH /api/nodes/page/${pg1}/title`]: { body: { ok: true } },
    });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Alpha Page');

    const menu = await openRowMenu(pg1);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Rename' }));
    const input = await within(rowOf(pg1)).findByRole('textbox');
    fireEvent.change(input, { target: { value: 'Renamed Page' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() =>
      expect(postedBodies(fetchMock, 'PATCH', `/api/nodes/page/${pg1}/title`)).toEqual([
        { title: 'Renamed Page' },
      ]),
    );
  });

  it('sends nothing on Escape and rejects an empty title', async () => {
    const fetchMock = mockFetch({
      ...bookStubs('editor'),
      [`PATCH /api/nodes/page/${pg1}/title`]: { body: { ok: true } },
    });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Alpha Page');

    const menu = await openRowMenu(pg1);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Rename' }));
    const input = await within(rowOf(pg1)).findByRole('textbox');
    fireEvent.change(input, { target: { value: 'Discarded' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(rowOf(pg1).querySelector('.rename-input')).toBeNull());

    // Second attempt: an empty value must not be committed.
    fireEvent.contextMenu(rowOf(pg1), { clientX: 40, clientY: 120 });
    const menu2 = await screen.findByRole('menu');
    fireEvent.click(within(menu2).getByRole('menuitem', { name: 'Rename' }));
    const input2 = await within(rowOf(pg1)).findByRole('textbox');
    fireEvent.change(input2, { target: { value: '   ' } });
    fireEvent.keyDown(input2, { key: 'Enter' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(countCalls(fetchMock, 'PATCH')).toBe(0);
  });

  it('renames the routed book through its own tree row', async () => {
    const fetchMock = mockFetch({
      ...bookStubs('admin'),
      [`PATCH /api/nodes/book/${book1}/title`]: { body: { ok: true } },
    });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Beta Page');

    // The whole-structure tree (spec 10 §1) keeps the routed book as a
    // regular row: its context menu and inline editor live inside the row.
    const row = rowOf(book1);
    expect(row.textContent).toContain('Handbuch');
    fireEvent.contextMenu(row, { clientX: 60, clientY: 80 });
    const menu = await screen.findByRole('menu');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Rename' }));
    const input = await within(rowOf(book1)).findByRole('textbox');
    fireEvent.change(input, { target: { value: '  Handbuch neu  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() =>
      expect(postedBodies(fetchMock, 'PATCH', `/api/nodes/book/${book1}/title`)).toEqual([
        { title: 'Handbuch neu' },
      ]),
    );
    await waitFor(() => expect(rowOf(book1).querySelector('.rename-input')).toBeNull());
  });

  it('renames a node from its overview tile without the sidebar row', async () => {
    const fetchMock = mockFetch({
      ...bookStubs('editor'),
      [`PATCH /api/nodes/page/${pg1}/title`]: { body: { ok: true } },
    });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Alpha Page');

    const tile = await waitFor(() => tileOf('Alpha Page'));
    fireEvent.contextMenu(tile, { clientX: 300, clientY: 200 });
    const menu = await screen.findByRole('menu');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Rename' }));
    // The editor belongs to the tile itself, not to a sidebar row.
    const input = await within(tile).findByRole('textbox');
    fireEvent.change(input, { target: { value: 'Tile Renamed' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() =>
      expect(postedBodies(fetchMock, 'PATCH', `/api/nodes/page/${pg1}/title`)).toEqual([
        { title: 'Tile Renamed' },
      ]),
    );
  });
});

describe('move dialog (card 18b)', () => {
  it('disables invalid targets and moves to the chosen end position', async () => {
    const fetchMock = mockFetch({
      ...bookStubs('editor'),
      [`POST /api/nodes/page/${pg2}/move`]: {
        body: { type: 'page', id: pg2, parent: { type: 'chapter', id: ch1 }, position: 2048 },
      },
    });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Beta Page');

    const menu = await openRowMenu(pg2);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Move' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Move "Beta Page"')).toBeTruthy();

    // The picker loads the full tenant tree; sources of invalid targets:
    // the organization row and the node's own row must be disabled.
    const picker = await within(dialog).findByRole('tree');
    await waitFor(() => expect(within(picker).getAllByRole('treeitem').length).toBeGreaterThan(3));
    const orgRow = within(picker).getByRole('treeitem', { name: /Org/ });
    const ownRow = within(picker).getByRole('treeitem', { name: /Beta Page/ });
    expect(orgRow.getAttribute('aria-disabled')).toBe('true');
    expect(ownRow.getAttribute('aria-disabled')).toBe('true');

    // The chapter accepts the page; the dialog then offers its zones.
    fireEvent.click(within(picker).getByRole('treeitem', { name: /Chapter One/ }));
    const endRadio = await within(dialog).findByRole('radio', {
      name: 'At the end of "Chapter One"',
    });
    fireEvent.click(endRadio);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));

    await waitFor(() =>
      expect(postedBodies(fetchMock, 'POST', `/api/nodes/page/${pg2}/move`)).toEqual([
        { targetType: 'chapter', targetId: ch1 },
      ]),
    );
    expect(await screen.findByText('Moved.')).toBeTruthy();
    // The undo toast is the same as for drag (card 18 contract).
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
  });
});

describe('delete confirm popover (card 18b, spec 10 §2)', () => {
  it('states the descendant count and deletes without an undo offer', async () => {
    const fetchMock = mockFetch({
      ...bookStubs('editor'),
      [`DELETE /api/nodes/chapter/${ch1}`]: { body: { ok: true } },
    });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Chapter One');

    const menu = await openRowMenu(ch1);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    // Spec 10 §2: one small confirm popover, not a modal form.
    expect(dialog.classList.contains('confirm-popover')).toBe(true);
    expect(within(dialog).getByText('Delete "Chapter One"?')).toBeTruthy();
    // The chapter subtree has exactly one page.
    expect(await within(dialog).findByText('This also deletes one nested item.')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          (call) =>
            (call[1]?.method ?? 'GET') === 'DELETE' &&
            String(call[0]) === `/api/nodes/chapter/${ch1}`,
        ),
      ).toBe(true),
    );
    expect(await screen.findByText('Deleted.')).toBeTruthy();
    // Restore arrives with the trash card — the toast must NOT offer undo.
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('says a leaf has no nested items', async () => {
    mockFetch({
      ...bookStubs('editor'),
      [`DELETE /api/nodes/page/${pg1}`]: { body: { ok: true } },
    });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Alpha Page');

    const menu = await openRowMenu(pg1);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('It has no nested items.')).toBeTruthy();
  });

  it('Cancel closes the popover and sends nothing', async () => {
    const fetchMock = mockFetch(bookStubs('editor'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Alpha Page');

    const menu = await openRowMenu(pg1);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('It has no nested items.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(countCalls(fetchMock, 'DELETE')).toBe(0);
  });

  it('Escape closes the popover and sends nothing', async () => {
    const fetchMock = mockFetch(bookStubs('editor'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Alpha Page');

    const menu = await openRowMenu(pg1);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('It has no nested items.');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(countCalls(fetchMock, 'DELETE')).toBe(0);
  });
});

describe('keyboard moves (card 18b)', () => {
  it('Alt+Up reorders before the previous sibling and offers undo', async () => {
    const fetchMock = mockFetch({
      ...bookStubs('editor'),
      [`POST /api/nodes/page/${pg2}/reorder`]: { body: { ok: true } },
    });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Beta Page');

    const treeEl = await focusRow(pg2);
    fireEvent.keyDown(treeEl, { key: 'ArrowUp', altKey: true });

    await waitFor(() =>
      expect(postedBodies(fetchMock, 'POST', `/api/nodes/page/${pg2}/reorder`)).toEqual([
        { beforeId: pg1 },
      ]),
    );
    expect(await screen.findByText('Moved.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
  });

  it('Alt+Right makes a page a sub-page of the previous sibling page', async () => {
    const fetchMock = mockFetch({
      ...bookStubs('editor'),
      [`POST /api/nodes/page/${pg2}/move`]: { body: { ok: true } },
    });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Beta Page');

    const treeEl = await focusRow(pg2);
    fireEvent.keyDown(treeEl, { key: 'ArrowRight', altKey: true });

    await waitFor(() =>
      expect(postedBodies(fetchMock, 'POST', `/api/nodes/page/${pg2}/move`)).toEqual([
        { targetType: 'page', targetId: pg1 },
      ]),
    );
  });

  it('Alt+Left lifts a nested page next to its chapter parent', async () => {
    const fetchMock = mockFetch({
      ...bookStubs('editor'),
      [`POST /api/nodes/page/${pg9}/move`]: { body: { ok: true } },
    });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Chapter One');
    fireEvent.click(within(tree).getByLabelText('Expand'));
    await within(tree).findByText('Child Page');

    const treeEl = await focusRow(pg9);
    fireEvent.keyDown(treeEl, { key: 'ArrowLeft', altKey: true });

    await waitFor(() =>
      expect(postedBodies(fetchMock, 'POST', `/api/nodes/page/${pg9}/move`)).toEqual([
        { targetType: 'book', targetId: book1, afterId: ch1 },
      ]),
    );
  });

  it('withholds Alt+Down on the last row without sending anything', async () => {
    const fetchMock = mockFetch(bookStubs('editor'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Beta Page');

    const treeEl = await focusRow(pg2);
    fireEvent.keyDown(treeEl, { key: 'ArrowDown', altKey: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(countCalls(fetchMock, 'POST')).toBe(0);
    expect(screen.queryByText('Moved.')).toBeNull();
  });
});
