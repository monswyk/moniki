// @vitest-environment jsdom
// Card L6 (spec 10 §4): pages are always editable in place — the editor
// mounts as soon as the page opens for editor/admin roles, there is no Edit
// button and no `E` mode switch. The session is a Yjs collaboration session
// (card 24), so this file drives a fake provider — never a real socket.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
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
function stubs(
  extra: Record<string, { body: unknown; holdUntil?: Promise<void> }> = {},
): Record<string, { body: unknown; holdUntil?: Promise<void> }> {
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
    // The history panel next to the live editor needs its (empty) list.
    [`GET /api/pages/${PAGE_ID}/versions?limit=20&offset=0`]: { body: { items: [], total: 0 } },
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

/**
 * Opens the page as the editor member and waits for the live editor. The
 * view boots the editor only once the Yjs session reports 'connected'
 * (card B3: rendering an un-synced Y.Doc shows ghost empty blocks), so the
 * fake provider is synced here the way a real one syncs within a few
 * hundred milliseconds.
 */
async function openEditor(): Promise<void> {
  await renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);
  await waitFor(() => {
    if (collabMock.last === null) throw new Error('collab session was never created');
  });
  connectSession();
  await screen.findByTestId('page-editor');
}

/** Drive the fake provider into the synced state the page editor needs. */
function connectSession(): void {
  const session = collabMock.last;
  if (session === null) throw new Error('collab session was never created');
  act(() => session.setConnected());
}

describe('page always editable (card L6, spec 10 §4; page bar of card F3)', () => {
  it('the page opens directly editable: title field, connected indicator, enabled toggle, no Edit/Done', async () => {
    await openEditor();
    // F3: the chip above the text is gone — pending edits are signalled
    // by the switch becoming the "Publish changes" button.
    expect(screen.queryByTestId('unpublished-chip')).toBeNull();
    expect(screen.getByDisplayValue('Release Notes')).toBeTruthy();
    // Card B3: the editor boots only after the provider synced, so the
    // indicator already reads connected on the first editor frame. The
    // F3 bar names the connected state "Saved" (Editor.dc.html).
    expect(screen.getByTestId('connection-state').textContent).toContain('Saved');
    // Card U1: the fixture is published and live-equal, so the page bar
    // switch reads "Unpublish" (enabled while connected).
    expect(screen.getByRole('switch', { name: 'Published' }).hasAttribute('disabled')).toBe(false);
    // Spec 10 §7: the mode-switch buttons are gone for good.
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(locationText()).toContain(PAGE_ID);
  });

  it('the indicator follows the provider: saved after sync, offline after drop', async () => {
    await openEditor();
    connectSession();
    expect(screen.getByTestId('connection-state').textContent).toContain('Saved');
    expect(screen.getByRole('switch', { name: 'Published' }).hasAttribute('disabled')).toBe(false);
    act(() => collabMock.last?.setDisconnected());
    expect(screen.getByTestId('connection-state').textContent).toContain('Offline');
    expect(screen.getByRole('switch', { name: 'Published' }).hasAttribute('disabled')).toBe(true);
  });

  it('publish snapshots the live state: no contentJson in the request, page stays editable', async () => {
    // Card U1: the toggle offers "Publish" on a published page only while
    // the live state differs from the published content (fixture override).
    fetchMock = mockFetch(
      stubs({
        [`GET /api/pages/${PAGE_ID}`]: { body: { ...pageBody, hasUnpublishedChanges: true } },
      }),
    );
    await openEditor();
    connectSession();

    // F3: with pending changes the bar shows the primary button (U1).
    fireEvent.click(screen.getByRole('button', { name: 'Publish changes' }));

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
    // L6: publishing does not leave a mode — the editor stays mounted.
    // The stub keeps reporting pending changes, so the button stays.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Publish changes' }).hasAttribute('disabled')).toBe(
        false,
      ),
    );
    expect(screen.getByTestId('page-editor')).toBeTruthy();
  });

  it('the history panel opens next to the mounted editor without tearing down the session', async () => {
    await openEditor();
    connectSession();

    // F3: the bar button carries the version number ("Versions v3").
    fireEvent.click(screen.getByRole('button', { name: /^Versions/ }));

    expect(await screen.findByRole('heading', { level: 2, name: 'Versions' })).toBeTruthy();
    expect(locationText()).toBe(`/t/acme/page/${PAGE_ID}-release-notes?history=1`);
    expect(screen.getByTestId('page-editor')).toBeTruthy();
    expect(collabMock.last?.destroyed).toBe(false);
  });

  it('the version view stays a read-only rendering and mounts no editor', async () => {
    mockFetch(
      stubs({
        [`GET /api/pages/${PAGE_ID}/versions/2`]: {
          body: { version: 2, title: 'Release Notes', contentJson: JSON.stringify(CONTENT) },
        },
      }),
    );
    await renderApp(`/t/acme/page/${PAGE_ID}-release-notes?version=2`);

    const banner = await screen.findByTestId('version-banner');
    expect(within(banner).getByText(/^Viewing version 2 of|^Viewing version 2$/)).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Release Notes' })).toBeTruthy();
    expect(screen.queryByTestId('page-editor')).toBeNull();
    expect(screen.queryByLabelText('Title')).toBeNull();
    // Card U1: the version view is a read view — no toggle in its header.
    expect(screen.queryByTestId('publish-toggle')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
    // Read-only views never create a Yjs session.
    expect(collabMock.last).toBeNull();
  });

  it('editing the title and blurring renames through the nodes service', async () => {
    await openEditor();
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
    connectSession();

    fireEvent.blur(screen.getByLabelText('Title'));
    expect(fetchMock.mock.calls.some(([url]) => url === `/api/nodes/page/${PAGE_ID}/title`)).toBe(
      false,
    );
  });

  it('an empty title blur reverts to the stored title without a rename call', async () => {
    await openEditor();
    connectSession();

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: '  ' } });
    fireEvent.blur(screen.getByLabelText('Title'));

    expect(screen.getByDisplayValue('Release Notes')).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => url === `/api/nodes/page/${PAGE_ID}/title`)).toBe(
      false,
    );
  });

  it('the avatar row shows the other editors from awareness, not the own tab', async () => {
    await openEditor();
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

  it('a live state newer than the last publish offers "Publish changes" (F3 replaced the chip)', async () => {
    mockFetch(
      stubs({
        [`GET /api/pages/${PAGE_ID}`]: { body: { ...pageBody, hasUnpublishedChanges: true } },
      }),
    );
    await openEditor();
    // F3: the "Unpublished changes" chip above the text is gone; the bar
    // switch turned into the primary publish button instead.
    expect(screen.queryByTestId('unpublished-chip')).toBeNull();
    const button = await screen.findByRole('button', { name: 'Publish changes' });
    expect(button.getAttribute('data-testid')).toBe('publish-toggle');
    expect(screen.queryByRole('switch')).toBeNull();
  });
});

describe("Publish/Unpublish toggle (card U1 on F3's page bar)", () => {
  it('a draft page offers Publish', async () => {
    mockFetch(stubs({ [`GET /api/pages/${PAGE_ID}`]: { body: { ...pageBody, status: 'draft' } } }));
    await openEditor();
    // F3: the switch — off with the "Draft" label, click publishes.
    expect(screen.getByRole('switch', { name: 'Draft' })).toBeTruthy();
    expect(screen.getByText('Draft')).toBeTruthy();
    expect(screen.queryByRole('switch', { name: 'Published' })).toBeNull();
  });

  it('a published page with pending changes offers Publish (publish first, then unpublish)', async () => {
    mockFetch(
      stubs({
        [`GET /api/pages/${PAGE_ID}`]: { body: { ...pageBody, hasUnpublishedChanges: true } },
      }),
    );
    await openEditor();
    expect(screen.getByRole('button', { name: 'Publish changes' })).toBeTruthy();
    // F3: no switch next to the button — the "Publish changes" button
    // replaces it (it replaced card 24's pending chip as the signal).
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('unpublishing labels itself, calls the unpublish route and the header follows the refetch', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fetchMock = mockFetch(
      stubs({
        [`POST /api/pages/${PAGE_ID}/unpublish`]: { body: { status: 'draft' }, holdUntil: gate },
      }),
    );
    await openEditor();
    connectSession();

    fireEvent.click(screen.getByRole('switch', { name: 'Published' }));
    // No silent action (spec 10): the pending state is labelled and locked.
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Unpublishing…' }).hasAttribute('disabled')).toBe(
        true,
      ),
    );
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) => url === `/api/pages/${PAGE_ID}/unpublish` && init?.method === 'POST',
      );
      expect(call).toBeTruthy();
    });

    // The server answers draft from now on; the mutation's invalidation
    // refetches the page, and badge plus toggle must follow immediately.
    fetchMock = mockFetch(
      stubs({ [`GET /api/pages/${PAGE_ID}`]: { body: { ...pageBody, status: 'draft' } } }),
    );
    act(() => release());

    await waitFor(() => expect(screen.getByRole('switch', { name: 'Draft' })).toBeTruthy());
    expect(screen.queryByRole('switch', { name: 'Published' })).toBeNull();
    expect(screen.getByText('Draft')).toBeTruthy();
  });

  it('publishing labels itself while the request is in flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockFetch(
      stubs({
        [`GET /api/pages/${PAGE_ID}`]: { body: { ...pageBody, hasUnpublishedChanges: true } },
        [`POST /api/pages/${PAGE_ID}/publish`]: { body: { version: 4 }, holdUntil: gate },
      }),
    );
    await openEditor();
    connectSession();

    fireEvent.click(screen.getByRole('button', { name: 'Publish changes' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Publishing…' }).hasAttribute('disabled')).toBe(
        true,
      ),
    );
    act(() => release());
    // The stub still reports pending changes — the button stays the label
    // carrier for the finished request.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Publish changes' })).toBeTruthy(),
    );
  });

  it('readers never see the toggle', async () => {
    mockFetch(
      stubs({
        'GET /api/auth/me': {
          body: {
            user: { id: 'u-1', email: 'a@b.c', name: 'Ann', isInstanceAdmin: false, locale: 'en' },
            tenant: { key: 'acme', name: 'Acme', role: 'user' },
            tenants: [{ key: 'acme', name: 'Acme', role: 'user' }],
          },
        },
        [`GET /api/pages/${PAGE_ID}`]: { body: { ...pageBody, role: 'reader' } },
      }),
    );
    await renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);
    // Read view for readers: title as heading, no editor chrome at all.
    await screen.findByRole('heading', { level: 1, name: 'Release Notes' });
    expect(screen.queryByTestId('publish-toggle')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Unpublish' })).toBeNull();
  });
});
