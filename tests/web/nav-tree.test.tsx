// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installCleanup, mockFetch, renderApp, scrolledIntoView } from './helpers';

installCleanup();

/**
 * Card 17: the navigation tree consumes `tree.get` — nested rendering from a
 * mocked API, lazy expansion on user action, keyboard navigation per the
 * ARIA tree pattern, draft marking and role-gated "+" buttons — under the
 * whole-structure rule of spec 10 §1: the book route is the fixture and the
 * tree shows the entire chain organization > project > book > chapters and
 * pages, the ancestor part of it auto-expanded.
 */

// Entity ids are UUIDv7 (36 characters); the page route splits id and slug
// at the fixed length, so fixtures must respect it.
const org1 = '01927abf-0000-7000-8000-000000000001';
const prj1 = '01927abf-0000-7000-8000-000000000002';
const book1 = '01927abf-0000-7000-8000-000000000003';
const ch1 = '01927abf-0000-7000-8000-000000000004';
const pg1 = '01927abf-0000-7000-8000-000000000005';

const me = {
  user: { id: 'u-1', email: 'ada@example.com', name: 'Ada', isInstanceAdmin: false, locale: 'en' },
  tenant: { key: 'acme', name: 'Acme', role: 'admin' },
  tenants: [{ key: 'acme', name: 'Acme', role: 'admin' }],
};

function bookStub(role: string) {
  return {
    id: book1,
    projectId: prj1,
    name: 'Handbuch',
    description: null,
    coverAttachmentId: null,
    isPublic: false,
    position: 1024,
    role,
    chapterCount: 1,
    pageCount: 1,
  };
}

// Server shape pinned by tests/server/services/content/tree.test.ts: every
// non-tenant root answers with the root node ITSELF as the single entry of
// `nodes`, nesting the children in `nodes[0].children`. Web fixtures must
// mirror it exactly — the earlier flat `{nodes:[kinds…]}` form made the
// tests green against a payload the real server never sends.
const bookTree = {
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
};

const chapterTree = {
  nodes: [
    {
      type: 'chapter',
      id: ch1,
      title: 'Chapter One',
      position: 1024,
      hasChildren: true,
      children: [
        {
          type: 'page',
          id: '01927abf-0000-7000-8000-000000000009',
          title: 'Child Page',
          position: 1024,
          hasChildren: false,
          status: 'draft',
        },
      ],
    },
  ],
};

function bookStubs(bookRole: string) {
  return {
    'GET /api/auth/me': { body: me },
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    [`GET /api/books/${book1}`]: { body: bookStub(bookRole) },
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
    // Tenant root payload (depth 2, server shape): the organization rows ARE
    // the top-level `nodes` with their projects nested inside.
    'GET /api/tree?rootType=tenant&depth=2': {
      body: {
        nodes: [
          {
            type: 'organization',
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
    // Project root (wrapped shape): the book rows with `hasChildren` only.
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
    [`GET /api/tree?rootType=book&rootId=${book1}&depth=2`]: { body: bookTree },
    [`GET /api/tree?rootType=chapter&rootId=${ch1}&depth=2`]: { body: chapterTree },
  };
}

/** The sidebar element hosting the tree. */
function treeElement(): HTMLElement {
  const element = document.querySelector<HTMLElement>('.nav-tree');
  if (element === null) {
    throw new Error('tree container missing');
  }
  return element;
}

/** Waits until the tree root rows are rendered (data landed). */
async function treeReady(): Promise<HTMLElement> {
  await waitFor(() => expect(document.querySelector('.nav-tree ul.tree')).not.toBeNull());
  return treeElement();
}

describe('navigation tree', () => {
  it('renders the whole structure from the tenant root on every route', async () => {
    mockFetch(bookStubs('editor'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Chapter One');
    expect(within(tree).getByText('Release Notes')).toBeTruthy();
    // The tree never re-roots: the book route shows organization > project >
    // book > chapter/page at their true levels (spec 10 §1).
    const items = within(tree).getAllByRole('treeitem');
    expect(items.map((item) => item.getAttribute('aria-level'))).toEqual(['1', '2', '3', '4', '4']);
    expect(items.map((item) => item.closest('.tree-row')?.getAttribute('data-node-id'))).toEqual([
      org1,
      prj1,
      book1,
      ch1,
      pg1,
    ]);
    // Spec 10 §1: the nesting must also read from the indentation — every
    // level sits deeper than its parent and siblings share one indent. The
    // dropped chapter exception of the book-anchored tree broke exactly this
    // (a chapter rendered at 8 px, left of its own book at 52 px).
    const indentOf = (id: string): number => {
      const row = document.querySelector<HTMLElement>(`.tree-row[data-node-id="${id}"]`);
      if (row === null) {
        throw new Error(`row ${id} missing`);
      }
      return parseFloat(row.style.paddingLeft);
    };
    expect(indentOf(org1)).toBeLessThan(indentOf(prj1));
    expect(indentOf(prj1)).toBeLessThan(indentOf(book1));
    expect(indentOf(book1)).toBeLessThan(indentOf(ch1));
    expect(indentOf(ch1)).toBe(indentOf(pg1));
  });

  it('loads children lazily on expand and marks drafts', async () => {
    const fetchMock = mockFetch(bookStubs('editor'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Chapter One');
    expect(within(tree).queryByText('Child Page')).toBeNull();
    const before = fetchMock.mock.calls.length;

    fireEvent.click(within(tree).getByLabelText('Expand'));

    await within(tree).findByText('Child Page');
    const calls = fetchMock.mock.calls.slice(before).map((call) => String(call[0]));
    expect(calls).toContain(`/api/tree?rootType=chapter&rootId=${ch1}&depth=2`);
    expect(within(tree).getByText('Draft')).toBeTruthy();
    const persisted = window.localStorage.getItem('moniki:nav-tree:expanded');
    expect(persisted).toContain(ch1);
    // The auto-expanded ancestor chain lives in the same persisted state.
    expect(persisted).toContain(book1);
  });

  it('moves focus with the arrow keys and expands with ArrowRight', async () => {
    mockFetch(bookStubs('editor'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Chapter One');

    const items = within(tree).getAllByRole('treeitem');
    fireEvent.keyDown(tree, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0]);

    // Walk the auto-expanded chain down to the chapter, then expand the
    // focused chapter and step into its first child.
    fireEvent.keyDown(tree, { key: 'ArrowDown' }); // project row
    fireEvent.keyDown(tree, { key: 'ArrowDown' }); // book row
    fireEvent.keyDown(tree, { key: 'ArrowDown' }); // chapter row
    expect(document.activeElement).toBe(items[3]);
    fireEvent.keyDown(tree, { key: 'ArrowRight' });
    await within(tree).findByText('Child Page');
    fireEvent.keyDown(tree, { key: 'ArrowRight' });
    expect(document.activeElement?.textContent).toContain('Child Page');
  });

  it('collapses an expanded node with ArrowLeft', async () => {
    mockFetch(bookStubs('editor'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Chapter One');
    fireEvent.click(within(tree).getByLabelText('Expand'));
    await within(tree).findByText('Child Page');

    fireEvent.keyDown(tree, { key: 'ArrowDown' });
    fireEvent.keyDown(within(tree).getByText('Chapter One'), { key: 'ArrowLeft' });
    await waitFor(() => expect(within(tree).queryByText('Child Page')).toBeNull());
  });

  it('unwraps every wrapped route payload without recursion (server root shape)', async () => {
    mockFetch(bookStubs('editor'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Chapter One');
    // Regression (review round 1, now covering the whole chain): consuming a
    // wrapped root response as a flat children list rendered the root as its
    // own child and recursed until `RangeError: Maximum call stack size
    // exceeded`. With the tenant root every node — including the wrapped
    // project and book root rows — still renders exactly once.
    for (const id of [org1, prj1, book1, ch1, pg1]) {
      expect(document.querySelectorAll(`[data-node-id="${id}"]`).length).toBe(1);
    }
    const rows = within(tree).getAllByRole('treeitem');
    expect(rows.length).toBe(5);
  });
});

describe('overview pages', () => {
  it('shows organizations as tiles and remembers the list switch', async () => {
    mockFetch({
      'GET /api/auth/me': { body: me },
      'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
      'GET /api/organizations': {
        body: {
          organizations: [
            {
              id: org1,
              key: 'acme-org',
              name: 'Acme Org',
              description: 'Tools team',
              position: 1024,
            },
          ],
        },
      },
      // Tenant root: the organizations ARE the top-level `nodes`; at depth
      // 2 the server already nests their projects in `children`.
      'GET /api/tree?rootType=tenant&depth=2': {
        body: {
          nodes: [
            {
              type: 'organization',
              id: org1,
              title: 'Acme Org',
              position: 1024,
              hasChildren: true,
              children: [
                { type: 'project', id: prj1, title: 'Proj', position: 1024, hasChildren: false },
              ],
            },
          ],
        },
      },
    });
    renderApp('/t/acme');
    // The organization appears both as a tree row and as an overview tile.
    await waitFor(() => expect(screen.getAllByText('Acme Org').length).toBe(2));
    expect(document.querySelector('.tiles')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    await waitFor(() => expect(document.querySelector('.rows')).not.toBeNull());
    expect(document.querySelector('.tiles')).toBeNull();
    expect(window.localStorage.getItem('moniki:overview:view-mode')).toBe('list');
  });
});

describe('role-gated buttons', () => {
  it('hides create entry points on a book for readers', async () => {
    mockFetch(bookStubs('reader'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Chapter One');
    expect(screen.queryByRole('button', { name: 'New page' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New chapter' })).toBeNull();
    expect(within(tree).queryByLabelText('New in chapter')).toBeNull();
    expect(within(tree).queryByLabelText('New in page')).toBeNull();
  });

  it('shows the tree create entry points for editors and no content buttons', async () => {
    mockFetch(bookStubs('editor'));
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Chapter One');
    // Card L5 (spec 10 §4/§7): the content-area create buttons are gone;
    // only the tree's hover "+" entry points remain.
    expect(screen.queryByRole('button', { name: 'New page' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New chapter' })).toBeNull();
    expect(within(tree).getByLabelText('New in book')).toBeTruthy();
    expect(within(tree).getByLabelText('New in chapter')).toBeTruthy();
    expect(within(tree).getByLabelText('New in page')).toBeTruthy();
  });
});

// --- drag & drop (card 18) ---------------------------------------------------

// dnd-kit's element monitor queries ResizeObserver, which jsdom does not ship;
// an inert stub is enough because the tests drive every move by hand.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
if (globalThis.ResizeObserver === undefined) {
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
}

// Rows have no layout in jsdom, so the drag maths is fed a synthetic stack of
// 40 px rows: chapter at 0-40, page at 40-80, deeper rows below.
const rowLayout = new Map<string, { top: number; height: number }>();
Element.prototype.getBoundingClientRect = function rect(this: Element): DOMRect {
  const spec = rowLayout.get(this.getAttribute('data-node-id') ?? '') ?? { top: 0, height: 0 };
  return {
    x: 0,
    y: spec.top,
    left: 0,
    right: 200,
    top: spec.top,
    bottom: spec.top + spec.height,
    width: 200,
    height: spec.height,
    toJSON: () => ({}),
  } as DOMRect;
};

const POINTER = { button: 0, pointerId: 1, isPrimary: true };

function rowOf(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.tree-row[data-node-id="${id}"]`);
  if (el === null) {
    throw new Error(`row ${id} not rendered`);
  }
  return el;
}

/**
 * One pointer drag. The first move only trips the 6 px activation
 * constraint; the translation (and with it `over`) arrives with the move
 * after activation — like a real mouse.
 */
function dragStart(from: HTMLElement, fromY: number, toY: number): void {
  fireEvent.pointerDown(from, { ...POINTER, clientX: 10, clientY: fromY });
  fireEvent.pointerMove(document.body, {
    ...POINTER,
    clientX: 10,
    clientY: fromY + (toY - fromY) / 2,
  });
  fireEvent.pointerMove(document.body, { ...POINTER, clientX: 10, clientY: toY });
}

function dragRelease(y: number): void {
  fireEvent.pointerUp(document.body, { ...POINTER, clientX: 10, clientY: y });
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

describe('drag & drop (card 18)', () => {
  const moveResult = {
    type: 'page',
    id: pg1,
    parent: { type: 'chapter', id: ch1 },
    position: 3072,
  };

  it('drops a page into a chapter, offers Undo and sends the inverse move', async () => {
    const fetchMock = mockFetch({
      ...bookStubs('editor'),
      [`POST /api/nodes/page/${pg1}/move`]: { body: moveResult, status: 200 },
    });
    rowLayout.set(ch1, { top: 0, height: 40 });
    rowLayout.set(pg1, { top: 40, height: 40 });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Release Notes');

    dragStart(rowOf(pg1), 60, 20); // middle of pg1 onto the middle (inside) band of ch1
    // Capture the in-drag state first: a failed assertion must never leave an
    // unreleased drag behind — its sensors would leak into the next test.
    const overlayText = document.querySelector('.drag-overlay')?.textContent ?? '';
    const hintClass = rowOf(ch1).className;
    dragRelease(20);
    expect(overlayText).toContain('Release Notes');
    expect(hintClass).toContain('drop-inside');

    await screen.findByText('Moved.');
    expect(document.querySelector('[role="status"][aria-live="polite"]')).not.toBeNull();

    // dnd-kit keeps a capture-phase click stopper up for 50 ms after the
    // drop (suppresses the click a released drag would otherwise trigger);
    // a real user reaches "Undo" later than that, the test has to wait too.
    await new Promise((resolve) => setTimeout(resolve, 80));
    const undoBtn = screen.getByRole('button', { name: 'Undo' });
    fireEvent.click(undoBtn);
    await waitFor(() =>
      expect(postedBodies(fetchMock, 'POST', `/api/nodes/page/${pg1}/move`)).toHaveLength(2),
    );
    const bodies = postedBodies(fetchMock, 'POST', `/api/nodes/page/${pg1}/move`);
    expect(bodies[0]).toEqual({ targetType: 'chapter', targetId: ch1 });
    expect(bodies[1]).toEqual({ targetType: 'book', targetId: book1, afterId: ch1 });
  });

  it('shows no indicator and sends no request for an invalid target', async () => {
    const fetchMock = mockFetch(bookStubs('editor'));
    rowLayout.set(ch1, { top: 0, height: 40 });
    rowLayout.set(pg1, { top: 40, height: 40 });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Chapter One');

    dragStart(rowOf(ch1), 20, 60); // chapter into a page — no such container per spec 03
    // Spec 10 §3 puts a drag-start FRAME (`drop-valid`) on every possible
    // target row; this test is about the hover INDICATORS, which must stay
    // away from an invalid zone.
    const indicator =
      document.querySelector(
        '[class*="drop-before"], [class*="drop-after"], [class*="drop-inside"]',
      )?.className ?? '';
    dragRelease(60);
    expect(indicator).toBe('');

    await screen.findByText('Not a valid target.'); // card B1: refusal is visible
    const methods = fetchMock.mock.calls.map((call) => call[1]?.method ?? 'GET');
    expect(methods).not.toContain('POST');
    expect(screen.queryByText('Moved.')).toBeNull();
    expect(screen.queryByText('The move failed.')).toBeNull();
  });

  it('blocks the native dragstart so browser DnD never hijacks a row (card B1)', async () => {
    // Root cause of B1: row titles are anchors, and the browser starts a
    // native HTML drag on them, which detaches the dnd-kit PointerSensor
    // from its pointer stream — the drop never landed. Rows must refuse
    // native drags.
    mockFetch(bookStubs('editor'));
    rowLayout.set(ch1, { top: 0, height: 40 });
    rowLayout.set(pg1, { top: 40, height: 40 });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Release Notes');

    const event = new Event('dragstart', { bubbles: true, cancelable: true });
    rowOf(pg1).dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it('reorders beside a sibling and rolls back with the server message on failure', async () => {
    const fetchMock = mockFetch({
      ...bookStubs('editor'),
      [`POST /api/nodes/page/${pg1}/reorder`]: {
        body: { error: { code: 'conflict', message: 'Move rejected.' } },
        status: 409,
      },
    });
    rowLayout.set(ch1, { top: 0, height: 40 });
    rowLayout.set(pg1, { top: 40, height: 40 });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Release Notes');

    dragStart(rowOf(pg1), 60, 36); // bottom band of ch1: place page after the chapter
    const hintClass = rowOf(ch1).className;
    dragRelease(36);
    expect(hintClass).toContain('drop-after');

    await screen.findByText('Move rejected.');

    // Rollback: the optimistic removal is undone, the row sits where it was.
    expect(within(tree).getByText('Release Notes')).toBeTruthy();
    expect(within(tree).getAllByRole('treeitem').length).toBe(5);
    expect(postedBodies(fetchMock, 'POST', `/api/nodes/page/${pg1}/reorder`)).toEqual([
      { afterId: ch1 },
    ]);
  });

  it('frames possible targets and fades impossible rows during the drag', async () => {
    mockFetch(bookStubs('editor'));
    rowLayout.set(ch1, { top: 0, height: 40 });
    rowLayout.set(pg1, { top: 40, height: 40 });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Release Notes');

    dragStart(rowOf(pg1), 60, 20);
    // Capture everything before releasing: a failed assertion must never
    // leave an unreleased drag behind (sensor leak into the next test).
    const overlay = document.querySelector<HTMLElement>('.drag-overlay');
    const classOf = (id: string): string => rowOf(id).className;
    const classes = {
      overlayHtml: overlay?.innerHTML ?? '',
      overlayText: overlay?.textContent ?? '',
      org: classOf(org1),
      prj: classOf(prj1),
      book: classOf(book1),
      ch: classOf(ch1),
      pg: classOf(pg1),
    };
    dragRelease(20);

    // Spec 10 §3: the preview carries the type icon plus the label.
    expect(classes.overlayHtml).toContain('<svg');
    expect(classes.overlayText).toContain('Release Notes');
    // No org or project can ever take a page — those rows fade; the book
    // and the chapter accept it as a container — those rows frame (the
    // hovered chapter carries the zone indicator on top of the frame).
    expect(classes.org).toContain('drop-invalid');
    expect(classes.prj).toContain('drop-invalid');
    expect(classes.book).toContain('drop-valid');
    expect(classes.ch).toContain('drop-valid');
    expect(classes.ch).toContain('drop-inside');
    // The dragged row itself is not a target: it keeps `is-dragging` only.
    expect(classes.pg).toContain('is-dragging');
    expect(classes.pg).not.toContain('drop-');

    // After the drag the whole classification is gone.
    await waitFor(() => {
      expect(rowOf(ch1).className).not.toContain('drop-');
      expect(rowOf(org1).className).not.toContain('drop-');
    });
    expect(document.querySelector('.drag-overlay')).toBeNull();
  });

  it('expands a collapsed node after hovering 600 ms and drops nothing on cancel', async () => {
    const fetchMock = mockFetch(bookStubs('editor'));
    rowLayout.set(ch1, { top: 0, height: 40 });
    rowLayout.set(pg1, { top: 40, height: 40 });
    renderApp(`/t/acme/b/${book1}`);
    const tree = await treeReady();
    await within(tree).findByText('Chapter One');
    expect(within(tree).queryByText('Child Page')).toBeNull();

    dragStart(rowOf(pg1), 60, 20); // hover the collapsed chapter's inside band
    let expanded = false;
    try {
      // Spec 10 §3: the deadline is 600 ms — well before it the row must
      // still be collapsed, right after it the children appear.
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(within(tree).queryByText('Child Page')).toBeNull();
      await waitFor(() => expect(within(tree).queryByText('Child Page')).not.toBeNull(), {
        timeout: 3000,
      });
      expanded = true;
    } finally {
      fireEvent.keyDown(document.body, { key: 'Escape' }); // dnd-kit cancels the drag
    }
    expect(expanded).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const methods = fetchMock.mock.calls.map((call) => call[1]?.method ?? 'GET');
    expect(methods).not.toContain('POST');
  });

  it('marks the row of the current page with aria-current', async () => {
    mockFetch({
      ...bookStubs('editor'),
      'GET /api/pages/01927abf-0000-7000-8000-000000000005': {
        body: {
          id: pg1,
          bookId: book1,
          chapterId: null,
          parentPageId: null,
          title: 'Release Notes',
          slug: 'release-notes',
          status: 'published',
          version: 3,
          position: 2048,
          contentJson: null,
          role: 'editor',
          breadcrumb: {
            organization: { id: org1, name: 'Acme', slug: 'acme' },
            project: { id: prj1, name: 'Platform', slug: 'platform' },
            book: { id: book1, title: 'Runbook' },
            chapter: null,
            parents: [],
          },
        },
      },
      'GET /api/tree?rootType=page&rootId=01927abf-0000-7000-8000-000000000005&depth=2': {
        body: {
          rootType: 'page',
          rootId: pg1,
          nodes: [
            {
              id: pg1,
              type: 'page',
              title: 'Release Notes',
              slug: 'release-notes',
              status: 'published',
              version: 3,
              hasChildren: false,
              children: [],
            },
          ],
        },
      },
    });

    // The sidebar tree of a page route auto-expands the ancestor chain from
    // the breadcrumb (organization > project > book) and the row of the page
    // itself is the active one (card U4, spec 10 §1). The tree only mounts
    // once the page row resolved its parent references, so wait via queries.
    renderApp(`/t/acme/page/${pg1}-release-notes`);

    const active = (await screen.findByRole('treeitem', {
      name: 'Release Notes',
    })) as HTMLElement;
    expect(active.getAttribute('aria-current')).toBe('page');
    expect(active.closest('.tree-row')?.classList.contains('is-current')).toBe(true);
    const sibling = screen.getByRole('treeitem', {
      name: 'Chapter One',
    }) as HTMLElement;
    expect(sibling.getAttribute('aria-current')).toBeNull();
    // Spec 10 §1: the breadcrumb chain is expanded automatically and the
    // current row is scrolled into view.
    await waitFor(() => expect(scrolledIntoView).toContain(active.closest('.tree-row')));
    expect(
      within(active.closest('.nav-tree') as HTMLElement).getByText('Chapter One'),
    ).toBeTruthy();
  });
});
