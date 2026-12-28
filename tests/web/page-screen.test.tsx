// @vitest-environment jsdom
// Card F3 (page screen of 27.12.2026): structure contract of the reworked
// screen — the page bar below the header holds breadcrumb, presence,
// connection, meta, Versions and the publish switch; the toolbar docks
// into the bar below it (portal host outside the document surface); the
// document sits on one rounded surface; viewers and version views use the
// same bar without toolbar, switch and hover controls.
import { act, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installCleanup, mockFetch, renderApp } from './helpers';

installCleanup();

const collabMock = vi.hoisted(() => ({
  last: null as null | {
    destroyed: boolean;
    setConnected(): void;
    setDisconnected(): void;
  },
}));

vi.mock('../../src/web/editor/collab', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/web/editor/collab')>();
  const createFake = (pageId: string, user: { id: string; name: string }) => {
    const listeners = new Map<string, Set<() => void>>();
    const on = (event: string, fn: () => void): void => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)?.add(fn);
    };
    const off = (event: string, fn: () => void): void => {
      listeners.get(event)?.delete(fn);
    };
    const emit = (event: string): void => {
      listeners.get(event)?.forEach((fn) => fn());
    };
    const states = new Map<number, { user?: unknown }>();
    const awareness = {
      clientID: 7,
      getStates: () => states,
      on,
      off,
      setLocalStateField(field: string, value: unknown): void {
        states.set(7, { ...(states.get(7) ?? {}), [field]: value });
        emit('update');
      },
    };
    const slot = actual.slotFor(user.id);
    awareness.setLocalStateField('user', {
      ...user,
      slot,
      color: actual.resolvePresenceColor(slot),
    });
    // A second collaborator so the bar's avatar row has "others" to show.
    states.set(9, {
      user: { id: 'u-9', name: 'Bo', slot: 1, color: actual.resolvePresenceColor(1) },
    });
    const websocket = {
      status: 'connecting',
      on,
      off,
      connect: (): void => {
        emit('status');
      },
      destroy: (): void => {},
    };
    const provider = { synced: false, on, off, awareness, destroy: (): void => {} };
    const fake = {
      pageId,
      extensions: [],
      websocket,
      provider,
      awareness,
      destroyed: false,
      setConnected(): void {
        websocket.status = 'connected';
        emit('status');
        provider.synced = true;
        emit('synced');
      },
      setDisconnected(): void {
        websocket.status = 'disconnected';
        provider.synced = false;
        emit('status');
      },
      destroy(): void {
        fake.destroyed = true;
      },
    };
    collabMock.last = fake;
    return fake;
  };
  return { ...actual, collabSession: createFake };
});

const PAGE_ID = '01927abf-0000-7000-8000-000000000040';
const CONTENT = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      attrs: { blockId: '01927abf-0000-7000-8000-000000000041' },
      content: [{ type: 'text', text: 'Structured' }],
    },
  ],
};

function pageBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pageId: PAGE_ID,
    contentJson: JSON.stringify(CONTENT),
    role: 'editor',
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
    updatedAt: new Date().getTime(),
    updatedByName: 'Ann',
    hasUnpublishedChanges: false,
    ...overrides,
  };
}

function stubs(body: Record<string, unknown>): Record<string, unknown> {
  const role = String(body.role ?? 'editor');
  return {
    'GET /api/auth/me': {
      body: {
        user: { id: 'u-1', email: 'a@b.c', name: 'Ann', isInstanceAdmin: false, locale: 'en' },
        tenant: { key: 'acme', name: 'Acme', role },
        tenants: [{ key: 'acme', name: 'Acme', role }],
      },
    },
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    [`GET /api/pages/${PAGE_ID}`]: { body },
    'GET /api/tree?rootType=page&rootId=01927abf-0000-7000-8000-000000000040&depth=2': {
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
  };
}

async function openEditor(overrides: Record<string, unknown> = {}): Promise<void> {
  mockFetch(stubs(pageBody(overrides)) as never);
  await renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);
  await waitFor(() => {
    if (collabMock.last === null) throw new Error('collab session was never created');
  });
  act(() => collabMock.last?.setConnected());
  await screen.findByTestId('page-editor');
}

describe('page screen structure (card F3)', () => {
  beforeEach(() => {
    collabMock.last = null;
  });

  it('the bar holds breadcrumb left and presence, meta, Versions and switch right — in order', async () => {
    await openEditor();
    const bar = await screen.findByTestId('page-bar');
    expect(bar.querySelector('.page-bar__crumbs')).not.toBeNull();
    const right = screen.getByTestId('page-bar-right');
    const order = ['presence-avatars', 'page-bar-meta', 'versions-button', 'publish-toggle'];
    const positions = order.map((id) => {
      const el = screen.getByTestId(id);
      expect(right.contains(el)).toBe(true);
      return Array.from(right.querySelectorAll('*')).indexOf(el);
    });
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // Meta line: connection state plus "Last changed … by …".
    const meta = screen.getByTestId('page-bar-meta').textContent ?? '';
    expect(meta).toContain('Saved');
    expect(meta).toContain('Last changed today by Ann');
  });

  it('the toolbar docks into the bar below the page bar, outside the surface', async () => {
    await openEditor();
    const dock = screen.getByTestId('page-toolbar');
    expect(dock.querySelector('.editor-topbar')).not.toBeNull();
    // Portal: the toolbar left the editor DOM — it is a sibling of the
    // body, so the sticky position does not fight the surface's overflow.
    expect(document.querySelector('.page-editor .editor-topbar')).toBeNull();
    // The dock sits between the page bar and the document body.
    const bar = screen.getByTestId('page-bar');
    expect(bar.compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const surface = document.querySelector('.page-surface');
    if (surface === null) throw new Error('the document surface is missing');
    expect(dock.compareDocumentPosition(surface) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('the document renders on one rounded surface with the title above the text', async () => {
    await openEditor();
    const surface = document.querySelector('.page-surface');
    expect(surface).not.toBeNull();
    expect(surface?.querySelector('.page-title-input')).not.toBeNull();
    expect(surface?.querySelector('.page-editor')).not.toBeNull();
    // The empty-line placeholder is asserted in page-editor.test.tsx —
    // here the fake collab provider never fills the doc (no Y.Doc), so
    // decoration state is out of reach for the mounted app.
  });

  it('a long title stays fully readable in the wrapping field', async () => {
    const long =
      'Release Notes for the March release covering collaboration, publishing, versioning and search';
    await openEditor({ title: long });
    const field = document.querySelector<HTMLInputElement>('.page-title-input');
    expect(field?.value).toBe(long);
    // A textarea (not an input) is what lets the title wrap.
    expect(field?.tagName).toBe('TEXTAREA');
  });

  it('viewers get the same bar and surface without toolbar, switch or hover controls', async () => {
    mockFetch(stubs(pageBody({ role: 'reader' })) as never);
    await renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);
    expect(await screen.findByTestId('page-bar')).toBeDefined();
    expect(await screen.findByTestId('versions-button')).toBeDefined();
    const surface = document.querySelector('.page-surface');
    expect(surface?.querySelector('.page-title')?.textContent).toBe('Release Notes');
    expect(screen.queryByTestId('page-toolbar')).toBeNull();
    expect(screen.queryByTestId('publish-toggle')).toBeNull();
    expect(document.querySelector('.block-add')).toBeNull();
  });

  it('the version view keeps the banner above the surface and drops the toolbar', async () => {
    const versionStubs: Record<string, unknown> = {
      ...stubs(pageBody()),
      [`GET /api/pages/${PAGE_ID}/versions/2`]: {
        body: { version: 2, title: 'Release Notes', contentJson: JSON.stringify(CONTENT) },
      },
      [`GET /api/pages/${PAGE_ID}/versions`]: {
        body: { items: [{ version: 2, createdAt: 1_700_000_000_000, label: null }], total: 1 },
      },
    };
    mockFetch(versionStubs as never);
    await renderApp(`/t/acme/page/${PAGE_ID}-release-notes?version=2`);
    const banner = await screen.findByTestId('version-banner');
    const body = document.querySelector('.page-body');
    expect(body).not.toBeNull();
    // The banner precedes the surface's body container.
    expect(
      (body?.compareDocumentPosition(banner) ?? 0) & Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
    expect(document.querySelector('.page-body .page-surface')).not.toBeNull();
    expect(screen.queryByTestId('page-toolbar')).toBeNull();
    expect(screen.queryByTestId('publish-toggle')).toBeNull();
    // The breadcrumb of the version view is replaced by the Versions crumb.
    const crumbs = screen.getByTestId('page-bar').querySelector('.page-bar__crumbs');
    expect(within(crumbs as HTMLElement).getByText('Versions')).toBeDefined();
  });
});
