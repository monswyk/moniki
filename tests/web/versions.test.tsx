// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { installCleanup, locationText, mockFetch, renderApp } from './helpers';

/**
 * Versions UI (card 29, Versions.dc.html): the history panel in the right
 * column, the read-only version view with its banner, the diff view with
 * inline word marks and collapsed unchanged runs, the editors-only restore
 * and the search-param deep links (`?history=1`, `?version=n`, `?diff=a..b`).
 */

installCleanup();

const PAGE_ID = '01927abf-0000-7000-8000-000000000030';
const PAGE_PATH = `/t/acme/page/${PAGE_ID}-release-notes`;
const DAY = 86_400_000;

function block(id: string, text: string): unknown {
  return {
    type: 'paragraph',
    attrs: { blockId: id },
    content: [{ type: 'text', text }],
  };
}

const LIVE_CONTENT = { type: 'doc', content: [block('b1', 'Read me')] };
const V2_CONTENT = {
  type: 'doc',
  content: [
    block('u1', 'Unchanged one'),
    block('u2', 'Unchanged two'),
    block('b3', 'Runs on own container'),
    block('b4', 'Old text'),
  ],
};
const V3_CONTENT = {
  type: 'doc',
  content: [
    block('u1', 'Unchanged one'),
    block('u2', 'Unchanged two'),
    block('b3', 'Runs on PostgreSQL server'),
    block('b5', 'Brand new'),
  ],
};

function versionItem(
  version: number,
  source: 'ui' | 'mcp' | 'import',
  author: string | null,
  ageDays: number,
): unknown {
  return {
    version,
    title: 'Release Notes',
    author: author === null ? null : { id: 'u-x', name: author },
    source,
    createdAt: Date.now() - ageDays * DAY,
  };
}

const SMALL_LIST = {
  items: [
    versionItem(3, 'ui', 'Ann', 0),
    versionItem(2, 'mcp', 'Ben', 1),
    versionItem(1, 'import', null, 5),
  ],
  total: 3,
};

const DIFF_BODY = {
  from: { version: 2, title: 'Release Notes' },
  to: { version: 3, title: 'Release Notes' },
  changes: [
    {
      kind: 'changed',
      blockId: 'b3',
      type: 'paragraph',
      from: 2,
      to: 2,
      keys: ['text'],
      textDiff: [
        { type: 'equal', text: 'Runs on ' },
        { type: 'delete', text: 'own container' },
        { type: 'insert', text: 'PostgreSQL server' },
      ],
    },
    { kind: 'removed', index: 3, block: { blockId: 'b4', type: 'paragraph', text: 'Old text' } },
    { kind: 'added', index: 3, block: { blockId: 'b5', type: 'paragraph', text: 'Brand new' } },
  ],
  unchanged: 2,
};

function pageBody(role: 'editor' | 'reader', overrides: Record<string, unknown> = {}): unknown {
  return {
    pageId: PAGE_ID,
    contentJson: JSON.stringify(LIVE_CONTENT),
    role,
    breadcrumb: {
      organization: { id: 'org-1', title: 'Org' },
      project: { id: 'prj-1', title: 'Ship-it' },
      book: { id: 'bk-1', title: 'Manual' },
      chapter: null,
      parents: [],
    },
    id: PAGE_ID,
    bookId: 'bk-1',
    chapterId: null,
    parentPageId: null,
    title: 'Release Notes',
    slug: 'release-notes',
    status: 'published',
    version: 3,
    position: 'a0000',
    updatedAt: Date.now(),
    updatedByName: 'Ann',
    ...overrides,
  };
}

function stubs(
  role: 'editor' | 'reader',
  extra: Record<string, { body: unknown }> = {},
  pageOverrides: Record<string, unknown> = {},
  versionsBody: unknown = SMALL_LIST,
): Record<string, { body: unknown }> {
  return {
    'GET /api/auth/me': {
      body: {
        user: { id: 'u-1', email: 'a@b.c', name: 'Ann', isInstanceAdmin: false, locale: 'en' },
        tenant: { key: 'acme', name: 'Acme', role },
        tenants: [{ key: 'acme', name: 'Acme', role }],
      },
    },
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    [`GET /api/pages/${PAGE_ID}`]: { body: pageBody(role, pageOverrides) },
    'GET /api/tree?rootType=page&rootId=01927abf-0000-7000-8000-000000000030&depth=2': {
      body: {
        rootType: 'page',
        rootId: PAGE_ID,
        nodes: [
          {
            id: PAGE_ID,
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
    'GET /api/tree?rootType=book&rootId=bk-1&depth=2': {
      body: {
        rootType: 'book',
        rootId: 'bk-1',
        nodes: [
          {
            id: 'bk-1',
            type: 'book',
            title: 'Manual',
            position: 1024,
            hasChildren: true,
            children: [
              {
                id: PAGE_ID,
                type: 'page',
                title: 'Release Notes',
                slug: 'release-notes',
                status: 'published',
                version: 3,
                hasChildren: false,
              },
            ],
          },
        ],
      },
    },
    [`GET /api/pages/${PAGE_ID}/versions?limit=20&offset=0`]: { body: versionsBody },
    ...extra,
  };
}

function requestedUrls(fetchMock: ReturnType<typeof mockFetch>): string[] {
  return fetchMock.mock.calls.map(([input]) => String(input));
}

let fetchMock: ReturnType<typeof mockFetch>;

beforeEach(() => {
  fetchMock = mockFetch(stubs('editor'));
});

describe('History panel (card 29)', () => {
  it('lists versions with source badge and relative date, and pages further', async () => {
    const page1 = {
      items: Array.from({ length: 20 }, (_, i) => versionItem(25 - i, 'ui', 'Ann', 0)),
      total: 25,
    };
    const page2 = {
      items: Array.from({ length: 5 }, (_, i) => versionItem(5 - i, 'ui', 'Ann', 9)),
      total: 25,
    };
    fetchMock = mockFetch(
      stubs(
        'editor',
        {
          [`GET /api/pages/${PAGE_ID}/versions?limit=20&offset=20`]: { body: page2 },
        },
        {},
        page1,
      ),
    );
    await renderApp(`${PAGE_PATH}?history=1`);
    expect(await screen.findByRole('heading', { level: 2, name: 'Versions' })).toBeDefined();
    // Newest first, the current one labelled; the source badge per entry.
    expect(await screen.findByText('Version 25 · current')).toBeDefined();
    expect(screen.getByText('Version 24')).toBeDefined();
    expect(screen.getAllByText('Web').length).toBeGreaterThan(1);
    // The sentinel drives the next page (no IntersectionObserver in jsdom).
    expect(await screen.findByText('Version 1')).toBeDefined();
    expect(requestedUrls(fetchMock).some((url) => url.includes('offset=20'))).toBe(true);
    expect(screen.getAllByText('Version 1').length).toBe(1);
  });

  it('shows author, badges and the absolute tooltip for every entry', async () => {
    fetchMock = mockFetch(stubs('editor'));
    await renderApp(`${PAGE_PATH}?history=1`);
    expect(await screen.findByText('Version 3 · current')).toBeDefined();
    // Relative day plus clock time; the absolute timestamp in the tooltip.
    const today = await screen.findByText(/^Ann · today, \d{2}:\d{2}$/);
    expect(String(today.getAttribute('title'))).toMatch(/\d{4}/);
    expect(screen.getByText(/^Ben · yesterday, \d{2}:\d{2}$/)).toBeDefined();
    expect(screen.getByText(/^\d{2}\D\d{2}\D\d{4}$/)).toBeDefined();
    expect(screen.getByText('MCP')).toBeDefined();
    expect(screen.getByText('Import')).toBeDefined();
  });

  it('lists unpublished changes on top of a draft page and opens them as live', async () => {
    fetchMock = mockFetch(
      stubs('editor', {}, { status: 'draft', version: 1 }, { items: [], total: 0 }),
    );
    await renderApp(`${PAGE_PATH}?history=1`);
    const entry = await screen.findByText('Unpublished changes');
    expect(screen.getByText('No versions yet')).toBeDefined();
    fireEvent.click(entry);
    expect(locationText()).toBe(`${PAGE_PATH}?version=live`);
    // The live state renders read-only with its own banner, no Restore.
    expect(await screen.findByText('Viewing the unpublished changes')).toBeDefined();
    expect(screen.getByText('Read me')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
  });
});

describe('Version view (card 29)', () => {
  it('shows the banner with Back/Restore/Compare and the stored content', async () => {
    fetchMock = mockFetch(
      stubs('editor', {
        [`GET /api/pages/${PAGE_ID}/versions/2`]: {
          body: { version: 2, title: 'Release Notes', contentJson: JSON.stringify(V2_CONTENT) },
        },
      }),
    );
    await renderApp(`${PAGE_PATH}?version=2`);
    const banner = await screen.findByTestId('version-banner');
    expect(within(banner).getByText(/^Viewing version 2 of/)).toBeDefined();
    expect(await screen.findByText('Runs on own container')).toBeDefined();
    expect(screen.queryByText('Read me')).toBeNull();
    fireEvent.click(within(banner).getByRole('button', { name: 'Back to current' }));
    expect(locationText()).toBe(PAGE_PATH);
  });

  it('keeps Restore out of the banner for readers', async () => {
    fetchMock = mockFetch(
      stubs('reader', {
        [`GET /api/pages/${PAGE_ID}/versions/2`]: {
          body: { version: 2, title: 'Release Notes', contentJson: JSON.stringify(V2_CONTENT) },
        },
      }),
    );
    await renderApp(`${PAGE_PATH}?version=2`);
    const banner = await screen.findByTestId('version-banner');
    expect(within(banner).getByRole('button', { name: 'Back to current' })).toBeDefined();
    expect(within(banner).getByRole('button', { name: 'Compare with current' })).toBeDefined();
    expect(within(banner).queryByRole('button', { name: 'Restore' })).toBeNull();
    expect(screen.queryByText('Restore this version')).toBeNull();
  });

  it('restores through the service and reports the new version as a toast', async () => {
    fetchMock = mockFetch(
      stubs('editor', {
        [`GET /api/pages/${PAGE_ID}/versions/2`]: {
          body: { version: 2, title: 'Release Notes', contentJson: JSON.stringify(V2_CONTENT) },
        },
        [`POST /api/pages/${PAGE_ID}/versions/2/restore`]: { body: { version: 5 } },
      }),
    );
    await renderApp(`${PAGE_PATH}?version=2`);
    const banner = await screen.findByTestId('version-banner');
    fireEvent.click(within(banner).getByRole('button', { name: 'Restore' }));
    // Confirmation dialog follows the shared recipe; only editors get here.
    expect(await screen.findByRole('heading', { name: 'Restore version 2?' })).toBeDefined();
    const dialog = document.querySelector('.dialog');
    expect(dialog).not.toBeNull();
    fireEvent.click(within(dialog as HTMLElement).getByRole('button', { name: 'Restore' }));
    expect(await screen.findByText('Version 2 restored as version 5')).toBeDefined();
    expect(
      fetchMock.mock.calls.some(
        ([input, init]) =>
          String(input) === `/api/pages/${PAGE_ID}/versions/2/restore` && init?.method === 'POST',
      ),
    ).toBe(true);
    // The view returns to the page so the reloaded content is visible.
    await waitFor(() => expect(locationText()).toBe(PAGE_PATH));
  });
});

describe('Diff view (card 29, Versions.dc.html)', () => {
  const diffStubs = {
    [`GET /api/pages/${PAGE_ID}/diff?from=2&to=3`]: { body: DIFF_BODY },
    [`GET /api/pages/${PAGE_ID}/versions/3`]: {
      body: { version: 3, title: 'Release Notes', contentJson: JSON.stringify(V3_CONTENT) },
    },
  };

  it('marks new, removed and changed blocks with inline word marks', async () => {
    fetchMock = mockFetch(stubs('editor', diffStubs));
    await renderApp(`${PAGE_PATH}?diff=2..3`);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Compare Version 2 with Version 3' }),
    ).toBeDefined();
    // Word diff of the changed block renders as del/ins.
    const changedLabel = await screen.findByText('Changed');
    const changedRow = changedLabel.closest('.diff-row--changed');
    expect(changedRow).not.toBeNull();
    expect(changedRow?.querySelector('del')?.textContent).toBe('own container');
    expect(changedRow?.querySelector('ins')?.textContent).toBe('PostgreSQL server');
    // Kind labels carry the information even without color.
    expect(screen.getByText('New')).toBeDefined();
    expect(screen.getByText('Removed')).toBeDefined();
    expect(screen.getByText('Old text')).toBeDefined();
    expect(screen.getByText('Brand new')).toBeDefined();
    // Summary stats of the screen header.
    expect(screen.getByText('+ 1')).toBeDefined();
    expect(screen.getByText('− 1')).toBeDefined();
  });

  it('collapses unchanged blocks into an expandable strip', async () => {
    fetchMock = mockFetch(stubs('editor', diffStubs));
    await renderApp(`${PAGE_PATH}?diff=2..3`);
    const strip = await screen.findByText(/2 unchanged blocks hidden/);
    expect(screen.queryByText('Unchanged one')).toBeNull();
    fireEvent.click(
      within(strip.parentElement as HTMLElement).getByRole('button', { name: 'show' }),
    );
    expect(screen.getByText('Unchanged one')).toBeDefined();
    expect(screen.getByText('Unchanged two')).toBeDefined();
    expect(within(strip.parentElement as HTMLElement).getByRole('button', { name: 'hide' }));
  });

  it('opens version picks and the live comparison from the selects', async () => {
    fetchMock = mockFetch(stubs('editor', diffStubs));
    await renderApp(`${PAGE_PATH}?diff=2..3`);
    // Wait until the pick lists have loaded (options come from versions.list);
    // both selects carry the label, hence the All- variant.
    expect((await screen.findAllByText('Version 3 (current)')).length).toBe(2);
    const toSelect = screen.getByLabelText('To');
    fireEvent.change(toSelect, { target: { value: '2' } });
    // Same version on both sides degrades to the plain version view.
    await waitFor(() => expect(locationText()).toBe(`${PAGE_PATH}?version=2`));
  });

  it('renders the live side of a version..live deep link', async () => {
    fetchMock = mockFetch(
      stubs('editor', {
        [`GET /api/pages/${PAGE_ID}/diff?from=2&to=live`]: {
          body: { ...DIFF_BODY, to: { version: 'live', title: 'Release Notes' } },
        },
      }),
    );
    await renderApp(`${PAGE_PATH}?diff=2..live`);
    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'Compare Version 2 with the current state',
      }),
    ).toBeDefined();
    // The live page document provides the `to` side; the server counts two
    // unchanged blocks ahead of the changed one.
    expect(await screen.findByText(/2 unchanged blocks hidden/)).toBeDefined();
    expect(screen.getByLabelText('To').textContent).toContain('the current state');
  });
});
