// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { tintIndexFor } from '../../src/web/components/OverviewList';
import { installCleanup, mockFetch, renderApp } from './helpers';

installCleanup();

/**
 * Card U5: the project overview per Overview.dc.html — one tinted tile per
 * child with a deterministic tint from the item id, the project
 * description under the title and the remembered tiles/list toggle.
 */

const orgId = '01927abf-0000-7000-8000-000000000001';
const prjId = '01927abf-0000-7000-8000-000000000002';
const bookA = '01927abf-0000-7000-8000-00000000000a';
const bookB = '01927abf-0000-7000-8000-00000000000b';

const me = {
  user: { id: 'u-1', email: 'ada@example.com', name: 'Ada', isInstanceAdmin: false, locale: 'en' },
  tenant: { key: 'acme', name: 'Acme', role: 'admin' },
  tenants: [{ key: 'acme', name: 'Acme', role: 'admin' }],
};

const org = {
  id: orgId,
  key: 'eng',
  name: 'Engineering',
  description: 'Org level description.',
  position: 1024,
};

const project = {
  id: prjId,
  organizationId: orgId,
  key: 'dev',
  name: 'Software Dev',
  description: 'Project description line.',
  position: 1024,
  role: 'admin',
};

const books = [
  {
    id: bookA,
    projectId: prjId,
    name: 'Moniki',
    description: 'Wiki concept.',
    coverAttachmentId: null,
    isPublic: false,
    position: 1024,
  },
  {
    id: bookB,
    projectId: prjId,
    name: 'Monbex',
    description: 'Gateway tool.',
    coverAttachmentId: null,
    isPublic: false,
    position: 2048,
  },
];

const projectTree = {
  nodes: [
    {
      type: 'project',
      id: prjId,
      title: 'Software Dev',
      position: 1024,
      hasChildren: true,
      children: [
        { type: 'book', id: bookA, title: 'Moniki', position: 1024, hasChildren: true },
        { type: 'book', id: bookB, title: 'Monbex', position: 2048, hasChildren: true },
      ],
    },
  ],
};

const stubs = {
  'GET /api/auth/me': { body: me },
  'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
  'GET /api/organizations': { body: { organizations: [org] } },
  [`GET /api/organizations/${orgId}`]: { body: { ...org, role: 'admin' } },
  [`GET /api/organizations/${orgId}/projects`]: { body: { projects: [project] } },
  [`GET /api/projects/${prjId}`]: { body: project },
  [`GET /api/projects/${prjId}/books`]: { body: { books } },
  [`GET /api/tree?rootType=project&rootId=${prjId}&depth=2`]: { body: projectTree },
  'GET /api/tree?rootType=tenant&depth=2': { body: { nodes: [] } },
};

function tileClasses(): string[] {
  return [...document.querySelectorAll('.tiles .item-tile')].map((tile) => tile.className);
}

describe('project overview (Overview.dc.html)', () => {
  it('renders one tinted tile per book with a deterministic tint class', async () => {
    mockFetch(stubs);
    renderApp('/t/acme/o/eng/p/dev');

    await screen.findByText('Moniki');
    expect(tileClasses().length).toBe(2);
    expect(tileClasses()).toContain(`item-tile item-tile--tint-${tintIndexFor(bookA)}`);
    expect(tileClasses()).toContain(`item-tile item-tile--tint-${tintIndexFor(bookB)}`);

    // The tint of an id survives a toggle round-trip.
    const first = tileClasses();
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    await waitFor(() => expect(document.querySelector('.rows')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Tiles' }));
    await waitFor(() => expect(document.querySelector('.tiles')).not.toBeNull());
    expect(tileClasses()).toEqual(first);
  });

  it('shows the project description under the title', async () => {
    mockFetch(stubs);
    renderApp('/t/acme/o/eng/p/dev');

    await screen.findByText('Moniki');
    expect(document.querySelector('.app-page-header--overview h1')?.textContent).toBe(
      'Software Dev',
    );
    expect(screen.getByText('Project description line.')).toBeTruthy();
    // Card L5 (spec 10 §4): no create button in the content area anymore —
    // structure is created in the tree; the header only toggles the view.
    expect(screen.queryByText('New book')).toBeNull();
    expect(document.querySelector('.page-actions .btn--primary')).toBeNull();
  });

  it('switches between tiles and list and remembers the choice', async () => {
    mockFetch(stubs);
    renderApp('/t/acme/o/eng/p/dev');

    await screen.findByText('Moniki');
    expect(document.querySelector('.tiles')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    await waitFor(() => expect(document.querySelector('.rows')).not.toBeNull());
    expect(document.querySelector('.tiles')).toBeNull();
    expect(document.querySelectorAll('.rows li').length).toBe(2);
    expect(window.localStorage.getItem('moniki:overview:view-mode')).toBe('list');

    fireEvent.click(screen.getByRole('button', { name: 'Tiles' }));
    await waitFor(() => expect(document.querySelector('.tiles')).not.toBeNull());
    expect(window.localStorage.getItem('moniki:overview:view-mode')).toBe('tiles');
  });

  it('maps every id onto a stable tint within the six pairs', () => {
    for (const id of [bookA, bookB, 'x', '', 'a-much-longer-uuid-like-identifier']) {
      const tint = tintIndexFor(id);
      expect(tint).toBeGreaterThanOrEqual(1);
      expect(tint).toBeLessThanOrEqual(6);
      expect(tintIndexFor(id)).toBe(tint);
    }
  });
});
