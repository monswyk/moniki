// @vitest-environment jsdom
// Card 20 kept the edit-mode entry points, card 24 replaced the save flow:
// the session (and with it dirty tracking and the discard dialog) is now a
// Yjs collaboration session, so this file drives a fake provider — never a
// real socket.
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installCleanup, locationText, mockFetch, renderApp } from './helpers';

installCleanup();

/** The fake session handle the driving tests use; `vi.hoisted` so it exists
 * before the hoisted `vi.mock` factory first runs. */
const collabMock = vi.hoisted(() => ({
  last: null as null | {
    destroyed: boolean;
    setConnected(): void;
    setDisconnected(): void;
    addPeer(user: { id: string; name: string }): void;
  },
}));

vi.mock('../../src/web/editor/collab', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/web/editor/collab')>();
  // The status strings mirror WebSocketStatus ('connecting' | 'connected' |
  // 'disconnected') — use-collab maps them through the real vendor enum.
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
      addPeer(peer: { id: string; name: string }): void {
        states.set(100 + states.size, {
          user: { ...peer, slot: actual.slotFor(peer.id), color: '#1f3352' },
        });
        emit('update');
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

const PAGE_ID = '01927abf-0000-7000-8000-000000000020';
const CONTENT = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      attrs: { blockId: '01927abf-0000-7000-8000-000000000021' },
      content: [{ type: 'text', text: 'Ship it' }],
    },
  ],
};

const pageBody = {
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
  // Meta line data of card U6: the page changed "today" by Ann.
  updatedAt: new Date().getTime(),
  updatedByName: 'Ann',
  // Card 24: the live collaboration state matches the last publish here.
  hasUnpublishedChanges: false,
};

/** Every page-view fetch stubbed for an editor member. */
function stubs(extra: Record<string, { body: unknown }> = {}): Record<string, { body: unknown }> {
  return {
    'GET /api/auth/me': {
      body: {
        user: { id: 'u-1', email: 'a@b.c', name: 'Ann', isInstanceAdmin: false, locale: 'en' },
        tenant: { key: 'acme', name: 'Acme', role: 'editor' },
        tenants: [{ key: 'acme', name: 'Acme', role: 'editor' }],
      },
    },
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    [`GET /api/pages/${PAGE_ID}`]: { body: pageBody },
    'GET /api/tree?rootType=page&rootId=01927abf-0000-7000-8000-000000000020&depth=2': {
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
    // Sidebar tree on a page route roots at the containing book (card U4:
    // the current page renders as the active row inside the tree).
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
    [`POST /api/pages/${PAGE_ID}/publish`]: { body: { version: 4 } },
    // Title editing stays a plain field: `nodes.rename` on blur (card 24).
    [`PATCH /api/nodes/page/${PAGE_ID}/title`]: { body: { ok: true } },
    ...extra,
  };
}

let fetchMock: ReturnType<typeof mockFetch>;

beforeEach(() => {
  fetchMock = mockFetch(stubs());
  collabMock.last = null;
});

async function openEditor(): Promise<void> {
  await renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);
  await screen.findByRole('heading', { level: 1, name: /Release Notes/ });
}

async function enterEditViaKey(): Promise<void> {
  fireEvent.keyDown(document.body, { key: 'e' });
  await screen.findByTestId('page-editor');
}

/** Drive the fake provider into the synced state the page editor needs. */
function connectSession(): void {
  const session = collabMock.last;
  if (session === null) throw new Error('collab session was never created');
  act(() => session.setConnected());
}

describe('page edit mode (cards 20 and 24)', () => {
  it('the E key opens the editor with a connecting indicator, no navigation', async () => {
    await openEditor();
    expect(screen.queryByTestId('unpublished-chip')).toBeNull();
    await enterEditViaKey();
    expect(screen.getByDisplayValue('Release Notes')).toBeTruthy();
    expect(screen.getByTestId('connection-state').textContent).toContain('Connecting');
    expect(screen.getByRole('button', { name: 'Publish' }).hasAttribute('disabled')).toBe(true);
    expect(locationText()).toContain(PAGE_ID);
  });

  it('the indicator follows the provider: saved after sync, offline after drop', async () => {
    await openEditor();
    await enterEditViaKey();
    connectSession();
    expect(screen.getByTestId('connection-state').textContent).toContain('Connected · saved');
    expect(screen.getByRole('button', { name: 'Publish' }).hasAttribute('disabled')).toBe(false);
    act(() => collabMock.last?.setDisconnected());
    expect(screen.getByTestId('connection-state').textContent).toContain('Offline');
    expect(screen.getByRole('button', { name: 'Publish' }).hasAttribute('disabled')).toBe(true);
  });

  it('publish snapshots the live state: no contentJson in the request', async () => {
    await openEditor();
    await enterEditViaKey();
    connectSession();

    fireEvent.click(screen.getByRole('button', { name: 'Publish' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) => url === `/api/pages/${PAGE_ID}/publish` && init?.method === 'POST',
      );
      expect(call).toBeTruthy();
      const body = JSON.parse(String(call?.[1]?.body)) as Record<string, unknown>;
      // The server takes the live state (spec 04) — the client sends nothing.
      expect(body.contentJson).toBeUndefined();
      expect(body.title).toBeUndefined();
    });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull());
  });

  it('Done leaves edit mode without confirmation and tears down the session', async () => {
    await openEditor();
    await enterEditViaKey();
    connectSession();

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    await waitFor(() => expect(screen.queryByTestId('page-editor')).toBeNull());
    expect(screen.queryByTestId('discard-dialog')).toBeNull();
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) => url === `/api/pages/${PAGE_ID}/publish` && init?.method === 'POST',
      ),
    ).toBe(false);
    expect(collabMock.last?.destroyed).toBe(true);
  });

  it('editing the title and blurring renames through the nodes service', async () => {
    await openEditor();
    await enterEditViaKey();
    connectSession();

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Release Notes v2' } });
    fireEvent.blur(screen.getByLabelText('Title'));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) => url === `/api/nodes/page/${PAGE_ID}/title` && init?.method === 'PATCH',
      );
      expect(call).toBeTruthy();
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({ title: 'Release Notes v2' });
    });
  });

  it('an unchanged title blur does not call the rename service', async () => {
    await openEditor();
    await enterEditViaKey();
    connectSession();

    fireEvent.blur(screen.getByLabelText('Title'));
    expect(fetchMock.mock.calls.some(([url]) => url === `/api/nodes/page/${PAGE_ID}/title`)).toBe(
      false,
    );
  });

  it('the avatar row shows the other editors from awareness, not the own tab', async () => {
    await openEditor();
    await enterEditViaKey();
    connectSession();
    act(() => {
      collabMock.last?.addPeer({ id: 'u-2', name: 'Bo Saha' });
      collabMock.last?.addPeer({ id: 'u-3', name: 'Cy' });
    });

    const row = await screen.findByTestId('presence-avatars');
    expect(row.textContent).toContain('BS');
    expect(row.textContent).toContain('C');
    expect(row.querySelector('span[title="Bo Saha"]')).toBeTruthy();
    expect(row.querySelector('span[title="Ann"]')).toBeNull();
  });

  it('a live state newer than the last publish shows the Unpublished chip', async () => {
    fetchMock = mockFetch(
      stubs({
        [`GET /api/pages/${PAGE_ID}`]: { body: { ...pageBody, hasUnpublishedChanges: true } },
      }),
    );
    await openEditor();
    const chip = await screen.findByTestId('unpublished-chip');
    expect(chip.textContent).toBe('Unpublished changes');
  });
});
