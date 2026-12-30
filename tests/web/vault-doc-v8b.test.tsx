// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import { TextSelection } from 'prosemirror-state';
import StarterKit from '@tiptap/starter-kit';

import type { VaultNodeRow } from '../../src/web/api/vaults';
import { slashItems } from '../../src/web/editor/slash-menu';
import { VaultMediaUpload } from '../../src/web/vault-doc/media';
import { VaultWikiLink, type VaultWikiContext } from '../../src/web/vault-doc/nodes';
import { VaultWikiSuggest } from '../../src/web/vault-doc/wiki-suggest';
import { installCleanup, mockFetch, renderApp, renderWithProviders } from './helpers';

installCleanup();

/**
 * Card V8b: the vault document gains the properties row, the `[[`
 * suggestion, uploads written as wiki embeds, the versions panel with a
 * line diff and the collapsed backlinks section.
 */

const vault1 = '01927abf-0000-7000-8000-000000000010';
const folder1 = '01927abf-0000-7000-8000-000000000011';
const concept = '01927abf-0000-7000-8000-000000000012';
const topic = '01927abf-0000-7000-8000-000000000013';
const picPng = '01927abf-0000-7000-8000-000000000014';
const sketchPng = '01927abf-0000-7000-8000-000000000015';

const me = {
  user: { id: 'u-1', email: 'ada@example.com', name: 'Ada', isInstanceAdmin: false, locale: 'en' },
  tenant: { key: 'acme', name: 'Acme', role: 'admin' },
  tenants: [{ key: 'acme', name: 'Acme', role: 'admin' }],
};

/** Frontmatter with one property per supported shape (text, number, date,
 * flow list) plus one complex block region, a wiki link and a broken one. */
const CONTENT = [
  '---',
  'title: Concept',
  'rank: 7',
  'due: 2026-05-01',
  'tags: [alpha, "b c"]',
  'meta:',
  '  owner: Ada',
  '  level: 3',
  '---',
  '',
  '# Vault concept',
  '',
  'See [[topic]] and [[missing-note]].',
  '',
].join('\n');

/** Version 2 lacks the `rank` line and words the link differently. */
const CONTENT_V2 = [
  '---',
  'title: Concept',
  'due: 2026-05-01',
  'tags: [alpha, "b c"]',
  'meta:',
  '  owner: Ada',
  '  level: 3',
  '---',
  '',
  '# Vault concept',
  '',
  'See [[topic]] only.',
  '',
].join('\n');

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

function nodeRow(id: string, kind: VaultNodeRow['kind'], name: string, path: string): VaultNodeRow {
  return { id, parentId: folder1, kind, name, path, protected: false } as VaultNodeRow;
}

const NODES: VaultNodeRow[] = [
  nodeRow(folder1, 'folder', 'notes', 'notes'),
  nodeRow(concept, 'file', 'concept.md', 'notes/concept.md'),
  nodeRow(topic, 'file', 'topic.md', 'notes/topic.md'),
  nodeRow(picPng, 'attachment', 'pic.png', 'notes/pic.png'),
];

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
        updatedAt: 1,
      },
      {
        ...base,
        id: concept,
        parentId: folder1,
        kind: 'file',
        name: 'concept.md',
        path: 'notes/concept.md',
        updatedAt: 2,
      },
      {
        ...base,
        id: topic,
        parentId: folder1,
        kind: 'file',
        name: 'topic.md',
        path: 'notes/topic.md',
        updatedAt: 3,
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
        updatedAt: 4,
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

const versionList = {
  versions: [
    {
      version: 3,
      authorId: 'u-1',
      authorName: 'Ada',
      source: 'ui',
      tokenName: null,
      createdAt: 1_700_000_001_000,
    },
    {
      version: 2,
      authorId: 'u-2',
      authorName: 'Ben',
      source: 'mcp',
      tokenName: 'ci',
      createdAt: 1_700_000_000_000,
    },
  ],
};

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
    [`GET /api/vaults/${vault1}/versions?nodeId=${concept}`]: { body: versionList },
    [`GET /api/vaults/${vault1}/versions/3?nodeId=${concept}`]: {
      body: { ...versionList.versions[0], content },
    },
    [`GET /api/vaults/${vault1}/versions/2?nodeId=${concept}`]: {
      body: { ...versionList.versions[1], content: CONTENT_V2 },
    },
    [`GET /api/vaults/${vault1}/nodes/${concept}/backlinks`]: { body: { links: [] } },
    ...extra,
  };
}

/** Stubs the API and opens the document page. */
function openDoc(
  role: 'admin' | 'editor' | 'reader' = 'editor',
  content: string = CONTENT,
  extra: Record<string, Stub> = {},
) {
  const fetchMock = mockFetch(stubs(role, content, extra));
  renderApp(`/t/acme/v/${vault1}/${concept}`);
  return fetchMock;
}

function writes(fetchMock: ReturnType<typeof mockFetch>, path: string) {
  return fetchMock.mock.calls
    .filter(([input, init]) => (init?.method ?? 'GET') === 'POST' && String(input) === path)
    .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
}

async function pmElement(): Promise<HTMLElement> {
  return waitFor(() => {
    const pm = document.querySelector<HTMLElement>('.ProseMirror');
    if (pm === null) {
      throw new Error('editor did not mount');
    }
    return pm;
  });
}

async function submitButton(): Promise<HTMLButtonElement> {
  return waitFor(() => {
    const btn = document.querySelector<HTMLButtonElement>('form button[type="submit"]');
    if (btn === null) {
      throw new Error('no dialog submit button');
    }
    return btn;
  });
}

// --- standalone editor harness ----------------------------------------------
// Typing into the mounted page editor needs a real browser (covered by the
// Chromium e2e test), so the interactive extension behaviour is exercised on
// a directly created editor like tests/web/editor-chrome.test.tsx does.

interface Harness {
  editor: Editor;
  view: Editor['view'];
}

function mountEditor(
  opts: {
    ctx?: Partial<VaultWikiContext>;
    nodes?: VaultNodeRow[];
    upload?: (file: File) => Promise<{ nodeId: string; name: string }>;
    onError?: (name: string) => void;
  } = {},
): Promise<Harness> {
  const created: Harness[] = [];
  const ctx: VaultWikiContext = {
    resolve: (target) => {
      const row = (opts.nodes ?? NODES).find(
        (n) =>
          n.kind !== 'folder' && (n.name.replace(/\.[^.]+$/, '') === target || n.path === target),
      );
      return row === undefined
        ? null
        : { nodeId: row.id, name: row.name, isImage: row.kind === 'attachment' };
    },
    open: () => {},
    attachmentUrl: (nodeId) => `/api/vaults/${vault1}/attachments/${nodeId}`,
    chipLabel: (info) => info.name.replace(/\.(md|markdown)$/i, ''),
    create: () => {},
    ...opts.ctx,
  };
  function HarnessComponent() {
    const hostRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
      const editor = new Editor({
        element: hostRef.current!,
        extensions: [
          StarterKit,
          VaultWikiLink.configure({ ctx: { current: ctx } }),
          VaultWikiSuggest({ nodesRef: { current: opts.nodes ?? NODES } }),
          VaultMediaUpload({
            upload: opts.upload ?? (async () => ({ nodeId: picPng, name: 'pic.png' })),
            onError: opts.onError ?? (() => {}),
          }),
        ],
        content: '<p>Start text</p>',
      });
      created.push({ editor, view: editor.view });
    }, []);
    return <div ref={hostRef} />;
  }
  renderWithProviders(<HarnessComponent />);
  return waitFor(() => {
    if (created.length === 0) {
      throw new Error('editor not created');
    }
    return created[0]!;
  });
}

function typeStr(h: Harness, text: string): void {
  for (const char of text) {
    const { from, to } = h.view.state.selection;
    const handled =
      h.view.someProp('handleTextInput', (fn) =>
        fn(h.view, from, to, char, () => h.view.state.tr),
      ) === true;
    if (!handled) {
      h.view.dispatch(h.view.state.tr.insertText(char));
    }
  }
}

function moveToEnd(h: Harness): void {
  const end = h.view.state.doc.content.size - 1;
  h.view.dispatch(h.view.state.tr.setSelection(TextSelection.create(h.view.state.doc, end)));
}

// ============================================================================
describe('vault document V8b — properties row', () => {
  it('shows every property type as a chip with the key as written', async () => {
    openDoc();
    const row = await screen.findByTestId('vault-props-row');
    expect(within(row).getByTestId('vault-prop-title').textContent).toContain('Concept');
    expect(within(row).getByTestId('vault-prop-rank').textContent).toContain('7');
    expect(within(row).getByTestId('vault-prop-due').textContent).toContain('2026-05-01');
    expect(within(row).getByTestId('vault-prop-tags').textContent).toContain('alpha, b c');
    // the nested block is the complex region (id = content-line index)
    expect(within(row).getByTestId('vault-prop-complex-4')).toBeTruthy();
  });

  it('rewrites only the touched property line', async () => {
    const fetchMock = openDoc();
    const chip = await screen.findByTestId('vault-prop-title');
    fireEvent.click(chip);
    const input = await screen.findByTestId('vault-prop-input');
    fireEvent.change(input, { target: { value: 'Gamma' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    await waitFor(() => {
      const body = writes(fetchMock, `/api/vaults/${vault1}/files`);
      expect(body.length).toBe(1);
      expect(body[0]?.content).toBe(CONTENT.replace('title: Concept', 'title: Gamma'));
    });
  });

  it('adds a property through the plus button', async () => {
    const fetchMock = openDoc();
    fireEvent.click(await screen.findByTestId('vault-props-add'));
    const input = await screen.findByTestId('vault-prop-input');
    fireEvent.change(input, { target: { value: 'status: done' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    await waitFor(() => {
      const body = writes(fetchMock, `/api/vaults/${vault1}/files`);
      const content = String(body[0]?.content ?? '');
      expect(
        content.startsWith(
          '---\ntitle: Concept\nrank: 7\ndue: 2026-05-01\ntags: [alpha, "b c"]\nmeta:\n  owner: Ada\n  level: 3\n',
        ),
      ).toBe(true);
      expect(content).toMatch(/\nstatus: done\n/);
    });
  });

  it('removes a property through the chip menu', async () => {
    const fetchMock = openDoc();
    fireEvent.click(await screen.findByTestId('vault-prop-menu-rank'));
    const menu = await screen.findByTestId('vault-prop-menu-open-rank');
    fireEvent.click(within(menu).getByText('Remove property'));
    await waitFor(() => {
      const body = writes(fetchMock, `/api/vaults/${vault1}/files`);
      expect(String(body[0]?.content)).not.toContain('rank: 7');
      expect(String(body[0]?.content)).toContain('title: Concept');
    });
  });

  it('edits complex YAML as plain text', async () => {
    const fetchMock = openDoc();
    fireEvent.click(await screen.findByTestId('vault-prop-complex-4'));
    const editor = await screen.findByTestId('vault-prop-region-editor');
    const textarea = editor.querySelector('textarea');
    expect(textarea?.value).toBe('meta:\n  owner: Ada\n  level: 3');
    fireEvent.change(textarea!, { target: { value: 'meta:\n  owner: Zed\n  level: 3' } });
    fireEvent.click(within(editor).getByTestId('vault-prop-region-save'));
    await waitFor(() => {
      const body = writes(fetchMock, `/api/vaults/${vault1}/files`);
      expect(String(body[0]?.content)).toBe(CONTENT.replace('owner: Ada', 'owner: Zed'));
    });
  });

  it('hides the row without frontmatter', async () => {
    openDoc('editor', '# Plain\n\nJust text.\n');
    await screen.findByTestId('vault-doc-surface');
    expect(screen.queryByTestId('vault-props-row')).toBeNull();
  });
});

describe('vault document V8b — suggestions and slash', () => {
  it('suggests files on [[ and writes the shortest unique form', async () => {
    const h = await mountEditor();
    moveToEnd(h);
    typeStr(h, 'More [[');
    const rows = await waitFor(() => {
      const found = document.querySelectorAll('.vault-suggest__row');
      if (found.length === 0) {
        throw new Error('no suggestion rows');
      }
      return found;
    });
    const labels = Array.from(rows).map((row) => row.textContent ?? '');
    // name AND path are shown per row
    expect(labels.some((l) => l.includes('topic') && l.includes('notes'))).toBe(true);
    typeStr(h, 'top');
    const filtered = await waitFor(() => {
      const found = document.querySelectorAll('.vault-suggest__row');
      if (found.length !== 1) {
        throw new Error(`expected one row, got ${found.length}`);
      }
      return found;
    });
    expect(filtered[0]!.textContent).toContain('topic');
    fireEvent.keyDown(h.view.dom, { key: 'Enter', code: 'Enter' });
    await waitFor(() => {
      expect(document.querySelectorAll('.vault-suggest__row').length).toBe(0);
    });
    // the shortest unique spelling is the bare name — no path, no extension
    const chips = Array.from(h.view.dom.querySelectorAll('.vault-wiki__chip')).map(
      (chip) => chip.textContent ?? '',
    );
    expect(chips).toContain('topic');
    expect(h.view.state.doc.textContent).not.toContain('notes/topic');
  });

  it('opens the popup when a whole [[query arrives in one batch', async () => {
    const h = await mountEditor();
    moveToEnd(h);
    const handled = h.view.someProp('handleTextInput', (fn) =>
      fn(
        h.view,
        h.view.state.selection.from,
        h.view.state.selection.to,
        ' See [[top',
        () => h.view.state.tr,
      ),
    );
    expect(handled).toBe(true);
    const rows = await waitFor(() => {
      const found = document.querySelectorAll('.vault-suggest__row');
      if (found.length !== 1) {
        throw new Error(`rows=${found.length}`);
      }
      return found;
    });
    expect(rows[0]!.textContent).toContain('topic');
    fireEvent.keyDown(h.view.dom, { key: 'Enter', code: 'Enter' });
    await waitFor(() => {
      expect(document.querySelectorAll('.vault-suggest__row').length).toBe(0);
    });
    const chips = Array.from(h.view.dom.querySelectorAll('.vault-wiki__chip')).map(
      (chip) => chip.textContent ?? '',
    );
    expect(chips).toContain('topic');
    expect(h.view.state.doc.textContent).toContain(' See ');
    expect(h.view.state.doc.textContent).not.toContain('[[');
  });

  it('the slash menu offers Properties when the page wires it', () => {
    const openProperties = vi.fn();
    const fakeT = ((key: string) => key) as never;
    const items = slashItems(fakeT, {
      pickImage: () => {},
      pickFile: () => {},
      openProperties,
    });
    const item = items.find((entry) => entry.id === 'properties');
    expect(item).toBeDefined();
    // the popup UI itself (typing '/' in a live editor) is verified in the
    // Chromium e2e test; here the item and its command contract are
    let ran = false;
    item!.run(
      {
        chain: () => ({
          focus: () => ({
            deleteRange: () => ({ run: () => (ran = true) }),
          }),
        }),
      } as never,
      { from: 0, to: 0 },
    );
    expect(ran).toBe(true);
    expect(openProperties).toHaveBeenCalledTimes(1);
  });
});

describe('vault document V8b — broken links and uploads', () => {
  it('marks broken chips and clicking one calls create with the target', async () => {
    const create = vi.fn();
    const h = await mountEditor({ ctx: { create } });
    h.editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'See ' },
            { type: 'vaultWikiLink', attrs: { target: 'missing-note' } },
          ],
        },
      ],
    });
    const broken = await waitFor(() => {
      const el = h.view.dom.querySelector<HTMLElement>('.vault-wiki__chip--broken');
      if (el === null) {
        throw new Error('no broken chip');
      }
      return el;
    });
    expect(broken.textContent).toBe('missing-note');
    fireEvent.click(broken);
    expect(create).toHaveBeenCalledWith('missing-note');
  });

  it('a pasted image is uploaded and written as ![[name]] with the free name', async () => {
    const upload = vi.fn(async () => ({ nodeId: sketchPng, name: 'pic-2.png' }));
    const h = await mountEditor({ upload });
    moveToEnd(h);
    const file = new File([new Uint8Array([1, 2, 3])], 'pic.png', { type: 'image/png' });
    const dataTransfer = {
      files: [file],
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
      types: ['Files'],
      getData: () => '',
    };
    fireEvent.paste(h.view.dom, { clipboardData: dataTransfer });
    await waitFor(() => {
      expect(upload).toHaveBeenCalledTimes(1);
      const embeds = Array.from(h.view.dom.querySelectorAll('.vault-wiki__chip--embed')).map(
        (chip) => chip.textContent ?? '',
      );
      // the taken name 'pic.png' was replaced by the server's free name
      expect(embeds.some((text) => text.includes('pic-2.png'))).toBe(true);
    });
  });
});

describe('vault document V8b — versions and backlinks', () => {
  it('lists versions with author and source and diffs two of them', async () => {
    openDoc();
    fireEvent.click(await screen.findByTestId('vault-versions-btn'));
    const panel = await screen.findByTestId('vault-versions-panel');
    expect(panel.textContent).toContain('Ada');
    expect(panel.textContent).toContain('Ben');
    expect(panel.textContent).toContain('ci');
    panel
      .querySelector<HTMLButtonElement>('[data-testid="vault-version-2"] .vault-versions__pick')!
      .click();
    await waitFor(() => {
      expect(within(panel).getByTestId('vault-version-2').className).toContain('is-selected');
    });
    panel
      .querySelector<HTMLButtonElement>('[data-testid="vault-version-3"] .vault-versions__pick')!
      .click();
    const diff = await screen.findByTestId('vault-versions-diff');
    expect(diff.textContent).toContain('+ rank: 7');
    expect(diff.textContent).toContain('- See [[topic]] only.');
    expect(diff.textContent).toContain('+ See [[topic]] and [[missing-note]].');
  });

  it('restores a version as a new version and reloads the document', async () => {
    const fetchMock = openDoc('editor', CONTENT, {
      [`POST /api/vaults/${vault1}/nodes/${concept}/restore`]: {
        body: {
          ...fileStub(CONTENT),
          version: 4,
          contentHash: 'c'.repeat(64),
          updatedAt: 1_700_000_090_000,
        },
      },
    });
    fireEvent.click(await screen.findByTestId('vault-versions-btn'));
    const panel = await screen.findByTestId('vault-versions-panel');
    fireEvent.click(within(panel).getByTestId('vault-version-restore-2'));
    fireEvent.click(await submitButton());
    await waitFor(() => {
      const body = writes(fetchMock, `/api/vaults/${vault1}/nodes/${concept}/restore`);
      expect(body[0]).toEqual({ version: 2 });
    });
    await waitFor(() => {
      expect(document.querySelector<HTMLElement>('.ProseMirror')?.textContent).toContain('only.');
    });
  });

  it('shows the backlinks collapsed when there are any', async () => {
    openDoc('editor', CONTENT, {
      [`GET /api/vaults/${vault1}/nodes/${concept}/backlinks`]: {
        body: {
          links: [
            {
              fileId: topic,
              name: 'topic.md',
              path: 'notes/topic.md',
              targetPath: 'notes/concept.md',
              anchor: null,
            },
          ],
        },
      },
    });
    const section = await screen.findByTestId('vault-backlinks');
    expect(within(section).queryByText('topic')).toBeNull();
    fireEvent.click(within(section).getByTestId('vault-backlinks-toggle'));
    expect(within(section).getByText('topic')).toBeTruthy();
  });

  it('hides the backlinks section without any link', async () => {
    openDoc();
    await screen.findByTestId('vault-props-row');
    expect(screen.queryByTestId('vault-backlinks')).toBeNull();
  });

  it('the create dialog writes the missing markdown file', async () => {
    const fetchMock = openDoc();
    const broken = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.vault-wiki__chip--broken');
      if (el === null) {
        throw new Error('no broken chip on the page');
      }
      return el;
    });
    fireEvent.click(broken);
    fireEvent.click(await submitButton());
    await waitFor(() => {
      const body = writes(fetchMock, `/api/vaults/${vault1}/files`);
      expect(body[0]).toEqual({ parentId: folder1, name: 'missing-note.md', content: '' });
    });
  });
});
