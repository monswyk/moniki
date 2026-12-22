// @vitest-environment jsdom
import { screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { installCleanup, mockFetch, renderApp } from './helpers';

/**
 * The read-view header of card U6 (Page.dc.html): status badge and action
 * row above the 36 px title, then the muted meta line
 * "Version n · last changed <relative> von <name>". Card L6 (spec 10 §4):
 * this read rendering belongs to viewers now — editors open directly
 * editable and never see it on the live page.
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

describe('Page read view (card U6, viewer side after card L6)', () => {
  it('viewers get badge, actions row, title and meta line like the screen', async () => {
    await renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);
    const title = await screen.findByRole('heading', { level: 1, name: 'Release Notes' });
    expect(title.className).toBe('page-read__title');
    // The status badge exists in the data model, so the screen chip shows.
    expect(await screen.findByText('Published')).toBeDefined();
    // The screen's right-aligned actions: Versions opens the history panel
    // (card 29). Spec 10 §7 removed the Edit button for every role.
    const versions = screen.getByRole('button', { name: 'Versions' });
    expect(versions.hasAttribute('disabled')).toBe(false);
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    // Meta line: version, relative day and updater in one muted line.
    expect(await screen.findByText('Version 3 · last changed today by Ann')).toBeDefined();
  });

  it('drops the updater tail when the name is unknown', async () => {
    fetchMock = mockFetch(stubs('reader', null));
    await renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);
    await screen.findByRole('heading', { level: 1, name: 'Release Notes' });
    expect(await screen.findByText('Version 3')).toBeDefined();
  });

  it('editors replace the read header with the inline title field, no Edit/Done button', async () => {
    fetchMock = mockFetch(stubs('editor', 'Ann'));
    await renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);
    // Class-scoped: the real editor chrome also carries label-like strings.
    await waitFor(() => expect(document.querySelector('.page-title-input')).not.toBeNull());
    expect(document.querySelector<HTMLInputElement>('.page-title-input')?.value).toBe(
      'Release Notes',
    );
    expect(screen.queryByRole('heading', { level: 1, name: 'Release Notes' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    // Card U1: published and live-equal fixture -> the single toggle reads
    // "Unpublish" for editors (viewers above never see it at all).
    expect(screen.getByRole('button', { name: 'Unpublish' })).toBeTruthy();
  });
});
