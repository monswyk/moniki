// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installCleanup, locationText, mockFetch, renderApp } from './helpers';

installCleanup();

/**
 * Card 17: the page create dialog posts the service placement of its anchor
 * (here: directly in a book) and navigates to the new page afterwards.
 */

const org1 = '01927abf-0000-7000-8000-000000000011';
const prj1 = '01927abf-0000-7000-8000-000000000012';
const book1 = '01927abf-0000-7000-8000-000000000013';
const pgNew = '01927abf-0000-7000-8000-000000000014';

const me = {
  user: { id: 'u-1', email: 'ada@example.com', name: 'Ada', isInstanceAdmin: false, locale: 'en' },
  tenant: { key: 'acme', name: 'Acme', role: 'admin' },
  tenants: [{ key: 'acme', name: 'Acme', role: 'admin' }],
};

const stubs = {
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
      role: 'editor',
      chapterCount: 0,
      pageCount: 0,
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
  // Server shape: a non-tenant root wraps the root node itself and carries
  // its (here empty, expanded) children inline — card 17 review round 1.
  [`GET /api/tree?rootType=book&rootId=${book1}&depth=2`]: {
    body: {
      nodes: [
        {
          type: 'book',
          id: book1,
          title: 'Handbuch',
          position: 1024,
          hasChildren: false,
          children: [],
        },
      ],
    },
  },
  [`GET /api/tree?rootType=page&rootId=${pgNew}&depth=2`]: {
    body: {
      nodes: [
        {
          type: 'page',
          id: pgNew,
          title: 'New Page',
          position: 1024,
          hasChildren: false,
          status: 'draft',
          children: [],
        },
      ],
    },
  },
  [`POST /api/pages`]: {
    body: {
      id: pgNew,
      bookId: book1,
      chapterId: null,
      parentPageId: null,
      title: 'New Page',
      slug: 'new-page',
      status: 'draft',
      version: 0,
      position: 1024,
    },
  },
  [`GET /api/pages/${pgNew}`]: {
    body: {
      id: pgNew,
      bookId: book1,
      chapterId: null,
      parentPageId: null,
      title: 'New Page',
      slug: 'new-page',
      status: 'draft',
      version: 0,
      position: 1024,
      contentJson: null,
      role: 'editor',
      breadcrumb: {
        organization: { id: org1, name: 'Org' },
        project: { id: prj1, name: 'Proj' },
        book: { id: book1, name: 'Handbuch' },
        chapter: null,
        parents: [],
      },
    },
  },
};

describe('create page dialog', () => {
  it('posts the book placement and navigates to the new page', async () => {
    const fetchMock = mockFetch(stubs);
    renderApp(`/t/acme/b/${book1}`);
    await screen.findByRole('button', { name: 'New page' });

    fireEvent.click(screen.getByRole('button', { name: 'New page' }));
    const dialog = await screen.findByRole('dialog', { name: 'New page' });
    fireEvent.input(within(dialog).getByLabelText('Title'), {
      target: { value: 'New Page' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(locationText()).toBe(`/t/acme/page/${pgNew}-new-page`));
    const post = fetchMock.mock.calls.find((call) => String(call[0]).endsWith('/api/pages'));
    if (post === undefined) {
      throw new Error('POST /api/pages was never issued');
    }
    const body = JSON.parse(String((post[1] as RequestInit).body)) as Record<string, unknown>;
    expect(body).toEqual({ bookId: book1, title: 'New Page' });

    // The fresh page is a draft with an empty document: status and the
    // "No content yet" notice are what card 17 renders.
    await screen.findByText('No content yet');
    expect(screen.getByText('Draft')).toBeTruthy();
  });
});
