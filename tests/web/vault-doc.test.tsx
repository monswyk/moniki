// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { installCleanup, locationText, mockFetch, renderApp } from './helpers';

installCleanup();

/**
 * Card V8: a vault file opens as an editable document. The page title
 * follows the level-1 heading rule, the menus hide what Markdown cannot
 * carry, V2 raw blocks appear as source blocks, autosave never fires
 * without a real change, a 409 names the winner and offers Reload and
 * "Copy my text", and readers see a read-only page.
 */

const vault1 = '01927abf-0000-7000-8000-000000000010';
const folder1 = '01927abf-0000-7000-8000-000000000011';
const concept = '01927abf-0000-7000-8000-000000000012';
const topic = '01927abf-0000-7000-8000-000000000013';
const picPng = '01927abf-0000-7000-8000-000000000014';

const me = {
  user: { id: 'u-1', email: 'ada@example.com', name: 'Ada', isInstanceAdmin: false, locale: 'en' },
  tenant: { key: 'acme', name: 'Acme', role: 'admin' },
  tenants: [{ key: 'acme', name: 'Acme', role: 'admin' }],
};

/** Body of the document under test: frontmatter, H1, wiki link, embed and
 * one HTML block (a V2 raw block). */
const CONTENT = [
  '---',
  'title: Concept',
  'tags: [a, b]',
  '---',
  '',
  '# Vault concept',
  '',
  'Body text with a [[topic|Some concept]] link:',
  '',
  '![[pic.png]]',
  '',
  '<div class="grid">',
  '  custom',
  '</div>',
  '',
].join('\n');

// jsdom implements neither Range method; ProseMirror's coordsAtPos (used by
// the BubbleMenu anchor) calls both and accepts zero rects.
const zeroRect = {
  x: 0,
  y: 0,
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  width: 0,
  height: 0,
  toJSON: () => ({}),
} as unknown as DOMRect;
Range.prototype.getClientRects ??= () =>
  ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => zeroRect;

// jsdom has no clipboard; the conflict dialog and the source view copy.
const writeText = vi.fn(async () => undefined);
Object.defineProperty(window.navigator, 'clipboard', { value: { writeText }, configurable: true });

function vaultTree() {
  const base = { protected: false, version: 1, contentHash: null, mime: null, size: null };
  return {
    vault: { id: vault1, key: 'docs', name: 'Dokumente', position: 1024 },
    nodes: [
      {
        ...base,
        id: folder1,
        parentId: null,
        kind: 'folder',
        name: 'notes',
        path: 'notes',
        updatedAt: 1_700_000_000_000,
      },
      {
        ...base,
        id: concept,
        parentId: folder1,
        kind: 'file',
        name: 'concept.md',
        path: 'notes/concept.md',
        updatedAt: 1_700_000_001_000,
      },
      {
        ...base,
        id: topic,
        parentId: folder1,
        kind: 'file',
        name: 'topic.md',
        path: 'notes/topic.md',
        updatedAt: 1_700_000_002_000,
      },
      {
        ...base,
        id: picPng,
        parentId: folder1,
        kind: 'attachment',
        name: 'pic.png',
        path: 'notes/pic.png',
        mime: 'image/png',
        size: 900,
        updatedAt: 1_700_000_003_000,
      },
    ],
  };
}

function fileStub(content: string, over: Record<string, unknown> = {}) {
  return {
    id: concept,
    parentId: folder1,
    kind: 'file',
    name: 'concept.md',
    path: 'notes/concept.md',
    protected: false,
    content,
    contentHash: 'a'.repeat(64),
    version: 3,
    updatedAt: 1_700_000_001_000,
    updatedBy: 'Ada',
    ...over,
  };
}

type Stub = { status?: number; body: unknown };

function stubs(
  role: 'admin' | 'editor' | 'reader',
  content: string,
  extra: Record<string, Stub> = {},
): Record<string, Stub> {
  return {
    'GET /api/auth/me': { body: me },
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    'GET /api/tenant/settings': { body: { settings: { vaultsEnabled: true } } },
    'GET /api/tree?rootType=tenant&depth=2': { body: { nodes: [] } },
    'GET /api/vaults': {
      body: { vaults: [{ id: vault1, key: 'docs', name: 'Dokumente', position: 1024, role }] },
    },
    [`GET /api/vaults/${vault1}/tree`]: { body: vaultTree() },
    [`GET /api/vaults/${vault1}/files/${concept}`]: { body: fileStub(content) },
    ...extra,
  };
}

function openDoc(
  role: 'admin' | 'editor' | 'reader' = 'editor',
  content: string = CONTENT,
  extra: Record<string, Stub> = {},
) {
  const fetchMock = mockFetch(stubs(role, content, extra));
  renderApp(`/t/acme/v/${vault1}/${concept}`);
  return fetchMock;
}

function postCalls(fetchMock: ReturnType<typeof mockFetch>) {
  return fetchMock.mock.calls
    .filter(
      ([input, init]) =>
        (init?.method ?? 'GET') === 'POST' && String(input) === `/api/vaults/${vault1}/files`,
    )
    .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
}

/** The editor mounts one effect after the surface appears. */
async function pmElement(): Promise<HTMLElement> {
  return waitFor(() => {
    const pm = document.querySelector<HTMLElement>('.ProseMirror');
    if (pm === null) {
      throw new Error('editor did not mount');
    }
    return pm;
  });
}

/** A real doc change without typing: split the heading with Enter. */
async function pressEnter() {
  const pm = await pmElement();
  fireEvent.keyDown(pm, { key: 'Enter', code: 'Enter' });
}

const savedBody = {
  id: concept,
  name: 'concept.md',
  path: 'notes/concept.md',
  contentHash: 'b'.repeat(64),
  version: 4,
  updatedAt: 1_700_000_090_000,
  coalesced: false,
};

describe('vault document page (card V8)', () => {
  it('shows the level-1 heading as the title inside the document', async () => {
    openDoc();
    const surface = await screen.findByTestId('vault-doc-surface');
    const heading = await within(surface).findByRole('heading', { level: 1 });
    expect(heading.textContent).toBe('Vault concept');
    expect(screen.queryByTestId('vault-doc-virtual-title')).toBeNull();
  });

  it('shows the file name as a virtual title when there is no H1', async () => {
    openDoc('editor', '---\ntitle: Concept\n---\n\nJust text.\n');
    const title = await screen.findByTestId('vault-doc-virtual-title');
    expect(title.textContent).toBe('concept');
  });

  it('hides what Markdown cannot carry and keeps the rest in the slash menu', async () => {
    openDoc();
    const pm = await pmElement();
    fireEvent.keyDown(pm, { key: '/', code: 'Slash' });
    const heading = await screen.findByText('Heading 1');
    expect(heading.textContent).toBe('Heading 1');
    expect(screen.queryByText('Two columns')).toBeNull();
    expect(screen.queryByText('Status')).toBeNull();
  });

  it('renders a V2 raw block as a source block with a hint', async () => {
    openDoc();
    await screen.findByTestId('vault-doc-surface');
    const raw = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.vault-raw');
      if (el === null) {
        throw new Error('no source block rendered');
      }
      return el;
    });
    const code = raw.querySelector('textarea');
    expect(code?.value).toContain('<div class="grid">');
    expect(raw.textContent).toContain('Moniki shows this block');
  });

  it('keeps frontmatter out of the editor and the links and embeds inside', async () => {
    openDoc();
    const surface = await screen.findByTestId('vault-doc-surface');
    await pmElement();
    expect(surface.textContent).not.toContain('title: Concept');
    const chip = within(surface).getByText('Some concept');
    const embed = await waitFor(() => {
      const img = document.querySelector('img.vault-wiki__embed-img');
      if (img === null) {
        throw new Error('embed image not rendered');
      }
      return img;
    });
    expect(embed.getAttribute('src')).toBe(`/api/vaults/${vault1}/attachments/${picPng}`);
    fireEvent.click(chip);
    await waitFor(() => expect(locationText()).toContain(`/v/${vault1}/${topic}`));
  });

  it('sends nothing while the document is unchanged (open and close)', async () => {
    const fetchMock = openDoc();
    await screen.findByTestId('vault-doc-surface');
    await new Promise((resolve) => setTimeout(resolve, 2200));
    console.log('POSTS:', JSON.stringify(postCalls(fetchMock)).slice(0, 600));
    expect(postCalls(fetchMock)).toHaveLength(0);
  });

  it('saves 1.5 s after a real change and returns to Saved', async () => {
    const fetchMock = openDoc('editor', CONTENT, {
      [`POST /api/vaults/${vault1}/files`]: { body: savedBody },
    });
    await screen.findByTestId('vault-doc-surface');
    await pressEnter();
    expect((await screen.findByTestId('vault-doc-status')).textContent).toContain('Not saved');
    await waitFor(() => expect(postCalls(fetchMock)).toHaveLength(1), { timeout: 4000 });
    const body = postCalls(fetchMock)[0];
    if (body === undefined) {
      throw new Error('autosave did not fire');
    }
    expect(body).toMatchObject({ parentId: folder1, name: 'concept.md', baseHash: 'a'.repeat(64) });
    expect(String(body.content)).toContain('title: Concept'); // frontmatter survives
    expect((await screen.findByTestId('vault-doc-status')).textContent).toContain('Saved');
  });

  it('names the winner on a 409 and offers Reload and Copy my text', async () => {
    const fetchMock = openDoc('editor', CONTENT, {
      [`POST /api/vaults/${vault1}/files`]: {
        status: 409,
        body: {
          error: {
            code: 'version_conflict',
            message: 'The file changed since you opened it.',
            details: { current_version: 4, changed_by: 'Bob' },
          },
        },
      },
    });
    await screen.findByTestId('vault-doc-surface');
    await pressEnter();
    const banner = await screen.findByTestId('vault-doc-conflict', {}, { timeout: 5000 });
    expect(banner.textContent).toContain('Changed by Bob. Your change was not saved.');
    expect(postCalls(fetchMock)).toHaveLength(1);
    fireEvent.click(within(banner).getByTestId('vault-doc-copy'));
    expect(writeText).toHaveBeenCalledTimes(1);
    fireEvent.click(within(banner).getByTestId('vault-doc-reload'));
    await waitFor(() => expect(screen.queryByTestId('vault-doc-conflict')).toBeNull());
    expect(screen.getByTestId('vault-doc-status').textContent).toContain('Saved');
  });

  it('shows readers a read-only page without any toolbar', async () => {
    const fetchMock = openDoc('reader');
    await screen.findByTestId('vault-doc-surface');
    expect(screen.queryByTestId('vault-doc-toolbar')).toBeNull();
    expect(screen.queryByTestId('vault-doc-status')).toBeNull();
    const pm = await pmElement();
    expect(pm.getAttribute('contenteditable')).toBe('false');
    // the stored text stays readable through View Markdown
    fireEvent.click(screen.getByTestId('vault-doc-view-markdown'));
    const pre = await screen.findByTestId('vault-doc-source');
    expect(pre.textContent).toContain(CONTENT);
    console.log('POSTS:', JSON.stringify(postCalls(fetchMock)).slice(0, 600));
    expect(postCalls(fetchMock)).toHaveLength(0);
  });

  it('View Markdown shows the exact stored text and returns on a second click', async () => {
    openDoc();
    await screen.findByTestId('vault-doc-surface');
    fireEvent.click(screen.getByTestId('vault-doc-view-markdown'));
    const pre = await screen.findByTestId('vault-doc-source-pre');
    expect(pre.textContent).toBe(CONTENT);
    fireEvent.click(screen.getByTestId('vault-doc-copy-source'));
    expect(writeText).toHaveBeenCalledWith(CONTENT);
    fireEvent.click(screen.getByTestId('vault-doc-view-markdown'));
    expect(screen.queryByTestId('vault-doc-source-pre')).toBeNull();
    expect(document.querySelector('.ProseMirror')).not.toBeNull();
  });
});
