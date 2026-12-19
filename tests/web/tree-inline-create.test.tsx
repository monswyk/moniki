// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installCleanup, locationText, mockFetch, renderApp } from './helpers';

installCleanup();

/**
 * Card L4 (spec 10 §2): create and rename inline in the tree. Every type is
 * created through the row "+"/the tree header "+" without a dialog (keys are
 * server-generated, card L3), Esc discards a draft, a server error keeps the
 * input, and rename runs via F2 or double-click on the label.
 */

// Entity ids are UUIDv7 (36 characters); fixtures must respect the length.
const org1 = '01927abf-0000-7000-8000-000000000001';
const prj1 = '01927abf-0000-7000-8000-000000000002';
const book1 = '01927abf-0000-7000-8000-000000000003';
const ch1 = '01927abf-0000-7000-8000-000000000004';
const pg1 = '01927abf-0000-7000-8000-000000000005'; // top-level page "Alpha Page"
const pg2 = '01927abf-0000-7000-8000-000000000006'; // top-level page "Beta Page"
const pg9 = '01927abf-0000-7000-8000-000000000009'; // nested page "Child Page"

// Ids the stubbed POST responses hand back for inline creates.
const newOrg = '01927abf-0000-7000-8000-0000000000a1';
const newPrj = '01927abf-0000-7000-8000-0000000000a2';
const newBook = '01927abf-0000-7000-8000-0000000000a3';
const newCh = '01927abf-0000-7000-8000-0000000000a4';
const newPg = '01927abf-0000-7000-8000-0000000000a5';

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

/** The book route with admin roles everywhere and the inline-create POSTs
 * answered; `extra` overrides single entries (error scenarios). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function routeStubs(extra: Record<string, any> = {}) {
  return {
    'GET /api/auth/me': { body: me },
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    'GET /api/organizations': {
      body: {
        organizations: [
          {
            id: org1,
            key: 'acme-org',
            name: 'Org',
            description: null,
            position: 1024,
            icon: null,
          },
        ],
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
    [`GET /api/books/${book1}`]: {
      body: {
        id: book1,
        projectId: prj1,
        name: 'Handbuch',
        description: null,
        coverAttachmentId: null,
        isPublic: false,
        position: 1024,
        role: 'admin',
        chapterCount: 1,
        pageCount: 2,
      },
    },
    [`GET /api/books/${book1}/chapters`]: { body: { chapters: [] } },
    [`GET /api/books/${book1}/pages`]: { body: { pages: [] } },
    [`GET /api/organizations/${org1}/projects`]: {
      body: {
        projects: [
          {
            id: prj1,
            organizationId: org1,
            key: 'proj',
            name: 'Proj',
            description: null,
            position: 1024,
            role: 'admin',
          },
        ],
      },
    },
    [`GET /api/projects/${prj1}/books`]: {
      body: { books: [{ id: book1, name: 'Handbuch', description: null, position: 1024 }] },
    },
    'GET /api/tree?rootType=tenant&depth=2': { body: tenantDepth2 },
    [`GET /api/tree?rootType=project&rootId=${prj1}&depth=2`]: { body: projectDepth2 },
    [`GET /api/tree?rootType=book&rootId=${book1}&depth=2`]: { body: bookTree },
    [`GET /api/tree?rootType=chapter&rootId=${ch1}&depth=2`]: { body: chapterTree },
    'POST /api/organizations': {
      status: 201,
      body: { id: newOrg, key: 'my-org', name: 'My Org', description: null, position: 1024 },
    },
    [`POST /api/organizations/${org1}/projects`]: {
      status: 201,
      body: { id: newPrj, key: 'my-proj', name: 'New project', position: 1024 },
    },
    [`POST /api/projects/${prj1}/books`]: {
      status: 201,
      body: { id: newBook, name: 'New book', position: 1024 },
    },
    [`POST /api/books/${book1}/chapters`]: {
      status: 201,
      body: { id: newCh, title: 'New chapter', position: 1024 },
    },
    'POST /api/pages': {
      status: 201,
      body: { id: newPg, bookId: book1, title: 'My Page', slug: 'my-page', status: 'draft' },
    },
    // The page route renders after the navigate-on-create; the editor's
    // payload stays empty on purpose.
    [`GET /api/pages/${newPg}`]: {
      body: {
        id: newPg,
        bookId: book1,
        chapterId: null,
        parentPageId: null,
        title: 'My Page',
        slug: 'my-page',
        description: null,
        status: 'draft',
        position: 1024,
        content: { blocks: [] },
      },
    },
    [`PATCH /api/nodes/page/${pg1}/title`]: { body: {} },
    [`PATCH /api/nodes/chapter/${ch1}/title`]: { body: {} },
    ...extra,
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

async function rowGone(id: string): Promise<HTMLElement> {
  await waitFor(() =>
    expect(document.querySelector(`.tree-row[data-node-id="${id}"]`)).not.toBeNull(),
  );
  return rowOf(id);
}

/** Await the row "+" once the role cache (filled by the page) has gated it in. */
async function plusFor(label: string, root?: HTMLElement): Promise<HTMLElement> {
  await waitFor(() =>
    expect(
      (root ?? document).querySelectorAll(`button[aria-label="${label}"]`).length,
    ).toBeGreaterThanOrEqual(1),
  );
  return root
    ? within(root).getByLabelText(label)
    : (document.querySelectorAll(`button[aria-label="${label}"]`)[0] as HTMLElement);
}

function postedBodies(fetchMock: ReturnType<typeof mockFetch>, method: string, url: string) {
  return fetchMock.mock.calls
    .filter((call) => (call[1]?.method ?? 'GET') === method && String(call[0]) === url)
    .map((call) => JSON.parse(String(call[1]?.body)));
}

function inputByLabel(name: string): HTMLInputElement {
  const input = screen.getByRole('textbox', { name });
  if (!(input instanceof HTMLInputElement)) {
    throw new Error(`textbox ${name} is not an input`);
  }
  return input;
}

describe('inline create in the tree (spec 10 §2)', () => {
  it('creates an organization inline from the tree header', async () => {
    const fetchMock = mockFetch(routeStubs());
    renderApp(`/t/acme/b/${book1}`);
    await treeReady();

    fireEvent.click(screen.getByRole('button', { name: 'New organization' }));
    const input = inputByLabel('New organization');
    // Focused and prefilled with the i18n default name, text selected.
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('New organization');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('New organization'.length);

    fireEvent.change(input, { target: { value: 'My Org' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    // Only the typed name goes out — no key, no description (card L3).
    await waitFor(() =>
      expect(postedBodies(fetchMock, 'POST', '/api/organizations')).toEqual([{ name: 'My Org' }]),
    );
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  });

  it('creates a project inline from the organization row', async () => {
    const fetchMock = mockFetch(routeStubs());
    // The organization route fills the `get`-role cache the row gate reads.
    renderApp(`/t/acme/o/acme-org`);
    await treeReady();

    await waitFor(() => expect(screen.queryAllByLabelText('New in organization')).toHaveLength(1));
    fireEvent.click(screen.getByLabelText('New in organization'));
    const projectInput = await waitFor(() => inputByLabel('New project'));
    fireEvent.blur(projectInput); // blur creates just like Enter
    await waitFor(() =>
      expect(postedBodies(fetchMock, 'POST', `/api/organizations/${org1}/projects`)).toEqual([
        { name: 'New project' },
      ]),
    );
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  });

  it('creates a book inline from the project row', async () => {
    const fetchMock = mockFetch(routeStubs());
    renderApp(`/t/acme/o/acme-org/p/${prj1}`);
    await treeReady();

    await waitFor(() => expect(screen.queryAllByLabelText('New in project')).toHaveLength(1));
    fireEvent.click(screen.getByLabelText('New in project'));
    const bookInput = await waitFor(() => inputByLabel('New book'));
    fireEvent.keyDown(bookInput, { key: 'Enter' });
    await waitFor(() =>
      expect(postedBodies(fetchMock, 'POST', `/api/projects/${prj1}/books`)).toEqual([
        { name: 'New book' },
      ]),
    );
  });

  it('offers chapter or page in a type-icon popover on the book row', async () => {
    const fetchMock = mockFetch(routeStubs());
    renderApp(`/t/acme/b/${book1}`);
    await treeReady();

    fireEvent.click(await plusFor('New in book'));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: 'New chapter' })).not.toBeNull();
    expect(within(menu).getByRole('menuitem', { name: 'New page' })).not.toBeNull();
    // Tiny popover with type icons: one leading icon per entry.
    expect(menu.querySelectorAll('.context-menu__icon svg')).toHaveLength(2);

    fireEvent.click(within(menu).getByRole('menuitem', { name: 'New chapter' }));
    const input = await waitFor(() => inputByLabel('New chapter'));
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(postedBodies(fetchMock, 'POST', `/api/books/${book1}/chapters`)).toEqual([
        { title: 'New chapter' },
      ]),
    );
  });

  it('creates pages under chapters and sub-pages under pages, then navigates to the page', async () => {
    const fetchMock = mockFetch(routeStubs());
    renderApp(`/t/acme/b/${book1}`);
    await treeReady();

    // Chapter row: the only child type is a page — no popover needed.
    fireEvent.click(await plusFor('New in chapter'));
    const chapterPage = await waitFor(() => inputByLabel('New page'));
    fireEvent.keyDown(chapterPage, { key: 'Enter' });
    await waitFor(() =>
      expect(postedBodies(fetchMock, 'POST', '/api/pages')).toEqual([
        { chapterId: ch1, title: 'New page' },
      ]),
    );
    // Spec 10 §2: the new page opens in the editor on the right.
    await waitFor(() => expect(locationText()).toBe(`/t/acme/page/${newPg}-my-page`));
  });

  it('creates a sub-page from a page row', async () => {
    const fetchMock = mockFetch(routeStubs());
    renderApp(`/t/acme/b/${book1}`);
    await treeReady();

    await rowGone(pg1);
    fireEvent.click(await plusFor('New in page', rowOf(pg1)));
    const input = await waitFor(() => inputByLabel('New sub-page'));
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(postedBodies(fetchMock, 'POST', '/api/pages')).toEqual([
        { parentPageId: pg1, title: 'New sub-page' },
      ]),
    );
    await waitFor(() => expect(locationText()).toBe(`/t/acme/page/${newPg}-my-page`));
  });

  it('discards the draft on Escape without any request', async () => {
    const fetchMock = mockFetch(routeStubs());
    renderApp(`/t/acme/b/${book1}`);
    await treeReady();

    fireEvent.click(await plusFor('New in chapter'));
    const input = await waitFor(() => inputByLabel('New page'));
    fireEvent.change(input, { target: { value: 'Never created' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    const writes = fetchMock.mock.calls.filter((call) => (call[1]?.method ?? 'GET') !== 'GET');
    expect(writes).toEqual([]);
  });

  it('closes the book popover on Escape without starting a draft', async () => {
    const fetchMock = mockFetch(routeStubs());
    renderApp(`/t/acme/b/${book1}`);
    await treeReady();

    fireEvent.click(await plusFor('New in book'));
    const menu = await screen.findByRole('menu');
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(screen.queryByRole('textbox')).toBeNull();
    const writes = fetchMock.mock.calls.filter((call) => (call[1]?.method ?? 'GET') !== 'GET');
    expect(writes).toEqual([]);
  });

  it('keeps the input with the server error under it and retries on the next commit', async () => {
    mockFetch(
      routeStubs({
        'POST /api/pages': {
          status: 400,
          body: { error: { code: 'invalid_input', message: 'Name already exists' } },
        },
      }),
    );
    renderApp(`/t/acme/b/${book1}`);
    await treeReady();

    fireEvent.click(await plusFor('New in chapter'));
    const input = await waitFor(() => inputByLabel('New page'));
    fireEvent.keyDown(input, { key: 'Enter' });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Name already exists');
    // The input stays with its content, editable for a retry.
    expect(screen.queryByRole('textbox', { name: 'New page' })).not.toBeNull();
    expect(input.value).toBe('New page');
  });
});

describe('inline rename in the tree (spec 10 §2)', () => {
  it('renames the focused row with F2 (Enter saves)', async () => {
    const fetchMock = mockFetch(routeStubs());
    renderApp(`/t/acme/b/${book1}`);
    await treeReady();

    const link = await screen.findByRole('treeitem', { name: /^Chapter One/ });
    link.focus();
    fireEvent.keyDown(link, { key: 'F2' });

    const input = await waitFor(() => inputByLabel('Rename'));
    expect(input.value).toBe('Chapter One');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('Chapter One'.length);

    fireEvent.change(input, { target: { value: 'Chapter Renamed' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(postedBodies(fetchMock, 'PATCH', `/api/nodes/chapter/${ch1}/title`)).toEqual([
        { title: 'Chapter Renamed' },
      ]),
    );
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  });

  it('renames via double-click (blur saves), blur on unchanged text sends nothing', async () => {
    const fetchMock = mockFetch(routeStubs());
    renderApp(`/t/acme/b/${book1}`);
    await treeReady();

    const link = await screen.findByRole('treeitem', { name: /^Alpha Page/ });
    fireEvent.doubleClick(link);
    const input = await waitFor(() => inputByLabel('Rename'));
    // Blur without any change closes the editor without a request.
    fireEvent.blur(input);
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(postedBodies(fetchMock, 'PATCH', `/api/nodes/page/${pg1}/title`)).toEqual([]);

    fireEvent.doubleClick(await screen.findByRole('treeitem', { name: /^Alpha Page/ }));
    const input2 = await waitFor(() => inputByLabel('Rename'));
    fireEvent.change(input2, { target: { value: 'Alpha Renamed' } });
    fireEvent.blur(input2); // blur saves just like Enter
    await waitFor(() =>
      expect(postedBodies(fetchMock, 'PATCH', `/api/nodes/page/${pg1}/title`)).toEqual([
        { title: 'Alpha Renamed' },
      ]),
    );
  });

  it('cancels the rename on Escape without a request', async () => {
    const fetchMock = mockFetch(routeStubs());
    renderApp(`/t/acme/b/${book1}`);
    await treeReady();

    fireEvent.doubleClick(await screen.findByRole('treeitem', { name: /^Beta Page/ }));
    const input = await waitFor(() => inputByLabel('Rename'));
    fireEvent.change(input, { target: { value: 'Nothing saved' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(fetchMock.mock.calls.filter((call) => (call[1]?.method ?? 'GET') === 'PATCH')).toEqual(
      [],
    );
  });
});
