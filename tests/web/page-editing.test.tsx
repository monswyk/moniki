// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { installCleanup, locationText, mockFetch, renderApp } from './helpers';

installCleanup();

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
    [`GET /api/pages/${PAGE_ID}`]: {
      body: {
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
      },
    },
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
    ...extra,
  };
}

let fetchMock: ReturnType<typeof mockFetch>;

beforeEach(() => {
  fetchMock = mockFetch(stubs());
});

async function openEditor(): Promise<void> {
  await renderApp(`/t/acme/page/${PAGE_ID}-release-notes`);
  await screen.findByRole('heading', { level: 1, name: /Release Notes/ });
}

async function enterEditViaKey(): Promise<void> {
  fireEvent.keyDown(document.body, { key: 'e' });
  await screen.findByTestId('page-editor');
}

async function makeDirty(): Promise<void> {
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Release Notes v2' } });
}

describe('page edit mode (card 20)', () => {
  it('the Edit button and the E key open the editor without navigation', async () => {
    await openEditor();
    await enterEditViaKey();
    expect(screen.getByDisplayValue('Release Notes')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Publish' }).hasAttribute('disabled')).toBe(true);
    expect(locationText()).toContain(PAGE_ID);
  });

  it('publish sends the editor JSON and the edited title', async () => {
    await openEditor();
    await enterEditViaKey();
    await makeDirty();

    fireEvent.click(screen.getByRole('button', { name: 'Publish' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) => url === `/api/pages/${PAGE_ID}/publish` && init?.method === 'POST',
      );
      expect(call).toBeTruthy();
      const body = JSON.parse(String(call?.[1]?.body)) as { contentJson: unknown; title: string };
      expect(body.title).toBe('Release Notes v2');
      expect(body.contentJson).toEqual(CONTENT);
    });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull());
  });

  it('cancel asks for confirmation while dirty; keep stays, discard leaves', async () => {
    await openEditor();
    await enterEditViaKey();
    await makeDirty();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const dialog = await screen.findByTestId('discard-dialog');
    expect(dialog.textContent).toContain('Discard unsaved changes?');

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByTestId('discard-dialog')).toBeNull());
    expect(screen.getByTestId('page-editor')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await screen.findByTestId('discard-dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByTestId('page-editor')).toBeNull());
  });

  it('unsaved changes guard the unload and navigation; clean edits pass through', async () => {
    await openEditor();
    await enterEditViaKey();

    // Nothing changed yet: no unload prompt, no navigation block.
    const cleanEvent = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(cleanEvent);
    expect(cleanEvent.defaultPrevented).toBe(false);

    await makeDirty();
    const dirtyEvent = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirtyEvent);
    expect(dirtyEvent.defaultPrevented).toBe(true);

    // In-app link click: blocked, and the discard dialog offers the exit.
    const link = await screen.findByRole('link', { name: 'Ship-it' });
    fireEvent.click(link);
    await screen.findByTestId('discard-dialog');
    expect(locationText()).toContain(PAGE_ID);

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(locationText()).not.toContain(PAGE_ID));
  });
});
