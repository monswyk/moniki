// @vitest-environment jsdom
import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installCleanup, mockFetch, renderApp } from './helpers';

installCleanup();

const PAGE_ID = '01927abf-0000-7000-8000-000000000020';
const H2_INTRO = '01927abf-0000-7000-8000-0000000000a1';
const H2_ROLLBACK = '01927abf-0000-7000-8000-0000000000a2';

/** Page document with one h1, two h2 sections and a paragraph between them. */
const CONTENT = {
  type: 'doc',
  content: [
    {
      type: 'heading',
      attrs: { level: 1, blockId: '01927abf-0000-7000-8000-0000000000b0' },
      content: [{ type: 'text', text: 'Release Notes' }],
    },
    {
      type: 'heading',
      attrs: { level: 2, blockId: H2_INTRO },
      content: [{ type: 'text', text: 'Introduction' }],
    },
    {
      type: 'paragraph',
      attrs: { blockId: '01927abf-0000-7000-8000-0000000000b1' },
      content: [{ type: 'text', text: 'Ship it' }],
    },
    {
      type: 'heading',
      attrs: { level: 2, blockId: H2_ROLLBACK },
      content: [{ type: 'text', text: 'Rollback' }],
    },
  ],
};

function stubs(contentJson: string | null, role: 'editor' | 'reader' = 'editor') {
  return {
    'GET /api/auth/me': {
      body: {
        user: { id: 'u-1', email: 'a@b.c', name: 'Ann', isInstanceAdmin: false, locale: 'en' },
        tenant: { key: 'acme', name: 'Acme', role },
        tenants: [{ key: 'acme', name: 'Acme', role }],
      },
    },
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    [`GET /api/pages/${PAGE_ID}`]: {
      body: {
        pageId: PAGE_ID,
        contentJson,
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
      },
    },
    [`GET /api/tree?rootType=page&rootId=${PAGE_ID}&depth=2`]: {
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
    // The sidebar tree on a page route roots at the containing book (U4).
    [`GET /api/tree?rootType=book&rootId=bk-1&depth=2`]: {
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

describe('page info panel (right sidebar, card U4)', () => {
  it('lists the level-2 headings of the page as anchors', async () => {
    mockFetch(stubs(JSON.stringify(CONTENT)));
    renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);

    const panel = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('.app-rightbar');
      expect(element).toBeTruthy();
      return element as HTMLElement;
    });
    expect(panel.getAttribute('aria-label')).toBe('Page info');
    expect(panel.textContent).toContain('On this page');

    const links = [...panel.querySelectorAll<HTMLAnchorElement>('.page-info__list a')];
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      `#${H2_INTRO}`,
      `#${H2_ROLLBACK}`,
    ]);
    expect(links.map((link) => link.textContent)).toEqual(['Introduction', 'Rollback']);
    expect(links[0]?.classList.contains('is-active')).toBe(false);
  });

  it('marks the section addressed by the URL hash as active', async () => {
    mockFetch(stubs(JSON.stringify(CONTENT)));
    renderApp(`/t/acme/page/${PAGE_ID}-release-notes#${H2_ROLLBACK}`);

    await screen.findByRole('link', { name: 'Rollback' });
    expect(screen.getByRole('link', { name: 'Rollback' }).classList.contains('is-active')).toBe(
      true,
    );
    expect(screen.getByRole('link', { name: 'Introduction' }).classList.contains('is-active')).toBe(
      false,
    );
  });

  it('renders no right sidebar when the page has no sections', async () => {
    // Reader: card L6 lets editors edit an empty page directly instead of
    // showing the "No content yet" hint, so the hint belongs to viewers.
    mockFetch(stubs(JSON.stringify({ type: 'doc', content: [] }), 'reader'));
    renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);

    // The empty-content hint proves the page data arrived; the TOC is
    // derived from the same response, so the panel must stay absent.
    await screen.findByTestId('no-content-yet');
    expect(document.querySelector('.app-rightbar')).toBeNull();
  });
});
