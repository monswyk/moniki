// @vitest-environment jsdom
import { screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { installCleanup, mockFetch, renderApp } from './helpers';

/**
 * The viewer side of the page screen (card U6 header, restructured by card
 * F3 to the 27.12.2026 layout): the page bar holds the breadcrumb and the
 * meta "Last changed <when> by <name>" plus the Versions button; the
 * document sits on the rounded surface. The status badge, actions row and
 * the old meta line above the text are gone — viewers never get the
 * publish switch. Card L6 (spec 10 §4): this read rendering belongs to
 * viewers only; editors open directly editable.
 */

installCleanup();

const PAGE_ID = '01927abf-0000-7000-8000-000000000030';

const CONTENT = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      attrs: { blockId: '01927abf-0000-7000-8000-000000000031' },
      content: [{ type: 'text', text: 'Read me' }],
    },
  ],
};

function pageBody(role: 'editor' | 'reader', updatedByName: string | null): unknown {
  return {
    pageId: PAGE_ID,
    contentJson: JSON.stringify(CONTENT),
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
    // Meta line data (card U6): changed today; the name is Ann or unknown.
    updatedAt: new Date().getTime(),
    updatedByName,
  };
}

function stubs(role: 'editor' | 'reader', updatedByName: string | null) {
  return {
    'GET /api/auth/me': {
      body: {
        user: { id: 'u-1', email: 'a@b.c', name: 'Ann', isInstanceAdmin: false, locale: 'en' },
        tenant: { key: 'acme', name: 'Acme', role },
        tenants: [{ key: 'acme', name: 'Acme', role }],
      },
    },
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    [`GET /api/pages/${PAGE_ID}`]: { body: pageBody(role, updatedByName) },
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
  };
}

let fetchMock: ReturnType<typeof mockFetch>;

beforeEach(() => {
  fetchMock = mockFetch(stubs('reader', 'Ann'));
});

describe('Page read view (card U6, viewer side after cards L6 and F3)', () => {
  it('viewers get the page bar, title on the surface and the meta line', async () => {
    await renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);
    const title = await screen.findByRole('heading', { level: 1, name: 'Release Notes' });
    expect(title.className).toBe('page-title');
    // The title sits inside the rounded document surface on the bar screen.
    expect(title.closest('.page-surface')).not.toBeNull();
    // The bar carries the breadcrumb and the Versions button (card 29);
    // Spec 10 §7 removed the Edit button for every role, F3 removed the
    // status badge and the old actions row entirely.
    expect(await screen.findByTestId('page-bar')).toBeDefined();
    const versions = screen.getByRole('button', { name: /Versions/ });
    expect(versions.hasAttribute('disabled')).toBe(false);
    expect(screen.getByTestId('version-num').textContent).toBe('v3');
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(screen.queryByText('Published')).toBeNull();
    // Meta line of the bar: relative day and updater; no switch for viewers.
    expect(await screen.findByText('Last changed today by Ann')).toBeDefined();
    expect(screen.queryByTestId('publish-toggle')).toBeNull();
  });

  it('drops the updater tail when the name is unknown', async () => {
    fetchMock = mockFetch(stubs('reader', null));
    await renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);
    await screen.findByRole('heading', { level: 1, name: 'Release Notes' });
    expect(await screen.findByText('Last changed today')).toBeDefined();
  });

  it('editors replace the read title with the inline title field on the same surface', async () => {
    fetchMock = mockFetch(stubs('editor', 'Ann'));
    await renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);
    // Class-scoped: the real editor chrome also carries label-like strings.
    await waitFor(() => expect(document.querySelector('.page-title-input')).not.toBeNull());
    expect(document.querySelector<HTMLInputElement>('.page-title-input')?.value).toBe(
      'Release Notes',
    );
    expect(document.querySelector('.page-title-input')?.closest('.page-surface')).not.toBeNull();
    expect(screen.queryByRole('heading', { level: 1, name: 'Release Notes' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    // Card U1 on F3's bar: published and live-equal fixture -> the switch
    // reads "Unpublish" for editors (viewers above never see it at all).
    expect(screen.getByRole('switch', { name: 'Published' })).toBeTruthy();
  });
});
