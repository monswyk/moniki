// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installCleanup, mockFetch, renderApp } from './helpers';

/**
 * Card L5 (spec 10 §4/§7): overview pages show their children as navigation
 * only — no create button in the content area, no create dialog anywhere;
 * an empty tenant points at the "+" in the tree instead.
 */

installCleanup();

const orgId = '01927abf-0000-7000-8000-000000000001';
const prjId = '01927abf-0000-7000-8000-000000000002';
const bookId = '01927abf-0000-7000-8000-00000000000a';
const chId = '01927abf-0000-7000-8000-00000000000c';
const pgId = '01927abf-0000-7000-8000-00000000000d';
const subId = '01927abf-0000-7000-8000-00000000000e';
const PAGE_ID = '01927abf-0000-7000-8000-000000000030';

const org = { id: orgId, key: 'acme-tools', name: 'Acme Tools', description: null, position: 1024 };
const project = {
  id: prjId,
  organizationId: orgId,
  key: 'ship-it',
  name: 'Ship-it',
  description: null,
  position: 1024,
};
const book = {
  id: bookId,
  projectId: prjId,
  name: 'Manual',
  description: null,
  coverAttachmentId: null,
  isPublic: false,
  position: 1024,
  chapterCount: 1,
  pageCount: 1,
};
const chapter = { id: chId, bookId, title: 'Chapter One', position: 1024 };

const node = (type: string, id: string, title: string, extra: Record<string, unknown> = {}) => ({
  type,
  id,
  title,
  position: 1024,
  hasChildren: false,
  ...extra,
});

function baseStubs(organizations: unknown[]) {
  return {
    'GET /api/auth/me': {
      body: {
        user: { id: 'u-1', email: 'a@b.c', name: 'Ann', isInstanceAdmin: false, locale: 'en' },
        tenant: { key: 'acme', name: 'Acme', role: 'admin' },
        tenants: [{ key: 'acme', name: 'Acme', role: 'admin' }],
      },
    },
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    'GET /api/organizations': { body: { organizations } },
    'GET /api/tree?rootType=tenant&depth=2': {
      body: {
        nodes: organizations.map((o) =>
          node('organization', (o as { id: string }).id, (o as { name: string }).name, {
            hasChildren: true,
          }),
        ),
      },
    },
    [`GET /api/organizations/${orgId}`]: { body: { ...org, role: 'admin' } },
    [`GET /api/organizations/${orgId}/projects`]: { body: { projects: [project] } },
    [`GET /api/projects/${prjId}`]: { body: { ...project, role: 'admin' } },
    [`GET /api/projects/${prjId}/books`]: { body: { books: [book] } },
    [`GET /api/tree?rootType=organization&rootId=${orgId}&depth=2`]: {
      body: {
        nodes: [
          node('organization', orgId, org.name, {
            hasChildren: true,
            children: [node('project', prjId, project.name)],
          }),
        ],
      },
    },
    [`GET /api/tree?rootType=project&rootId=${prjId}&depth=2`]: {
      body: {
        nodes: [
          node('project', prjId, project.name, {
            hasChildren: true,
            children: [node('book', bookId, book.name)],
          }),
        ],
      },
    },
    [`GET /api/books/${bookId}`]: { body: { ...book, role: 'editor' } },
    [`GET /api/books/${bookId}/chapters`]: { body: { chapters: [chapter] } },
    [`GET /api/chapters/${chId}`]: { body: { ...chapter, role: 'editor' } },
    [`GET /api/tree?rootType=book&rootId=${bookId}&depth=2`]: {
      body: {
        nodes: [
          node('book', bookId, book.name, {
            hasChildren: true,
            children: [node('chapter', chId, chapter.title)],
          }),
        ],
      },
    },
    [`GET /api/tree?rootType=chapter&rootId=${chId}&depth=2`]: {
      body: {
        nodes: [node('chapter', chId, chapter.title, { hasChildren: false })],
      },
    },
  };
}

/** Nothing clickable to create on the overview: no primary button in the
 * content area, no dialog in the document. */
function expectNoCreateUi(): void {
  expect(document.querySelector('.app-content .btn--primary')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
}

describe('overview pages are navigation only (card L5)', () => {
  it('tenant root with one organization shows no create button', async () => {
    mockFetch(baseStubs([org]));
    renderApp('/t/acme');
    expect(await screen.findByText('Acme Tools')).toBeTruthy();
    expectNoCreateUi();
    expect(screen.queryByText('New organization')).toBeNull();
  });

  it('empty tenant shows the tree hint instead of a create button', async () => {
    mockFetch(baseStubs([]));
    renderApp('/t/acme');
    expect(await screen.findByText('Use + in the tree to create an organization')).toBeTruthy();
    expect(screen.queryByText('New organization')).toBeNull();
    expectNoCreateUi();
  });

  it('organization overview shows no "New project" button', async () => {
    mockFetch(baseStubs([org]));
    renderApp(`/t/acme/o/${org.key}`);
    expect(await screen.findByText('Ship-it')).toBeTruthy();
    expectNoCreateUi();
    expect(screen.queryByText('New project')).toBeNull();
  });

  it('project overview shows no "New book" button', async () => {
    mockFetch(baseStubs([org]));
    renderApp(`/t/acme/o/${org.key}/p/${project.key}`);
    expect(await screen.findByText('Manual')).toBeTruthy();
    expectNoCreateUi();
    expect(screen.queryByText('New book')).toBeNull();
  });

  it('book overview shows no "New page" or "New chapter" button', async () => {
    mockFetch(baseStubs([org]));
    renderApp(`/t/acme/b/${bookId}`);
    expect(await screen.findByText('Chapter One')).toBeTruthy();
    expectNoCreateUi();
    expect(screen.queryByText('New page')).toBeNull();
    expect(screen.queryByText('New chapter')).toBeNull();
  });

  it('chapter overview shows no "New page" button', async () => {
    mockFetch(baseStubs([org]));
    renderApp(`/t/acme/c/${chId}`);
    expect(await screen.findByRole('heading', { name: 'Chapter One' })).toBeTruthy();
    expectNoCreateUi();
    expect(screen.queryByText('New page')).toBeNull();
  });

  it('page view lists sub-pages without a "New sub-page" button', async () => {
    const content = { type: 'doc', content: [] };
    mockFetch({
      ...baseStubs([org]),
      [`GET /api/pages/${PAGE_ID}`]: {
        body: {
          pageId: PAGE_ID,
          contentJson: JSON.stringify(content),
          role: 'editor',
          breadcrumb: {
            organization: { id: orgId, title: org.name },
            project: { id: prjId, title: project.name },
            book: { id: bookId, title: book.name },
            chapter: null,
            parents: [],
          },
          id: PAGE_ID,
          bookId,
          chapterId: null,
          parentPageId: null,
          title: 'Release Notes',
          slug: 'release-notes',
          status: 'published',
          version: 3,
          position: 'a0000',
          updatedAt: new Date().getTime(),
          updatedByName: 'Ann',
        },
      },
      [`GET /api/tree?rootType=page&rootId=${PAGE_ID}&depth=2`]: {
        body: {
          nodes: [
            node('page', PAGE_ID, 'Release Notes', {
              slug: 'release-notes',
              status: 'published',
              version: 3,
              hasChildren: true,
              children: [
                node('page', subId, 'Sub One', {
                  slug: 'sub-one',
                  status: 'draft',
                  version: 1,
                }),
              ],
            }),
          ],
        },
      },
      [`GET /api/tree?rootType=book&rootId=${bookId}&depth=2`]: {
        body: {
          nodes: [
            node('book', bookId, book.name, {
              hasChildren: true,
              children: [
                node('page', PAGE_ID, 'Release Notes', {
                  slug: 'release-notes',
                  status: 'published',
                  version: 3,
                }),
              ],
            }),
          ],
        },
      },
    });
    renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);
    expect(await screen.findByText('Sub One')).toBeTruthy();
    // The sub-pages section is navigation only: no button inside it.
    expect(document.querySelector('.subpages button')).toBeNull();
    expect(screen.queryByText('New sub-page')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
