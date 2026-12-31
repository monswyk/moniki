// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import {
  NodeActionsProvider,
  useNodeActions,
  type NodeCtx,
} from '../../src/web/components/node-actions';
import { TransferPicker, type PickerTarget } from '../../src/web/components/TransferPicker';
import type { TreeNode } from '../../src/web/api/types';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

installCleanup();

/**
 * Card V10 task 6 (the keyboard path): the context menu entry
 * "Copy or move to …" hands over to the row renderer's picker, and the
 * picker lists exactly the legal targets — arrow keys move the highlight,
 * Enter picks, Esc cancels, the mouse picks by clicking a row.
 */

const pageNode: TreeNode = {
  type: 'page',
  id: 'pg-1',
  title: 'Alpha Page',
  position: 1024,
  hasChildren: false,
  status: 'published',
};

function ctxFixture(overrides: Partial<NodeCtx> = {}): NodeCtx {
  return {
    node: pageNode,
    parent: null,
    ancestorIds: [],
    siblings: [pageNode],
    role: 'reader',
    tenantAdmin: false,
    create: [],
    isCurrent: false,
    host: 'row',
    ...overrides,
  };
}

/** Opens the real context menu through the provider's `openMenu` API. */
function MenuHost({ ctx }: { ctx: NodeCtx }): React.ReactElement {
  const actions = useNodeActions();
  return (
    <button type="button" onClick={() => actions.openMenu(40, 120, ctx, null)}>
      trigger
    </button>
  );
}

function renderMenu(ctx: NodeCtx): void {
  // Nothing in the menu flow talks to the server; guard against stray calls.
  mockFetch({});
  renderWithProviders(
    <MemoryRouter initialEntries={['/t/acme']}>
      <NodeActionsProvider>
        <MenuHost ctx={ctx} />
      </NodeActionsProvider>
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'trigger' }));
}

describe('context menu entry "Copy or move to …" (card V10)', () => {
  it('shows the entry with the i18n label and calls the transfer callback', async () => {
    const transfer = vi.fn();
    renderMenu(ctxFixture({ transfer }));
    const menu = await screen.findByRole('menu');
    const item = within(menu).getByRole('menuitem', { name: 'Copy or move to …' });
    // Task 6: also for readers (a copy only needs read on the source), so
    // it is the only entry a reader gets and comes before the rename gate.
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((entry) => entry.textContent),
    ).toEqual(['Copy or move to …']);

    fireEvent.click(item);
    expect(transfer).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });

  it('stays ahead of Rename for editors and is absent without a transfer callback', async () => {
    const transfer = vi.fn();
    renderMenu(ctxFixture({ role: 'editor', transfer }));
    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((entry) => entry.textContent),
    ).toEqual(['Copy or move to …', 'Rename', 'Move', 'Delete']);
    cleanup();

    renderMenu(ctxFixture({ role: 'editor' }));
    await waitFor(() =>
      expect(
        within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Rename' }),
      ).toBeTruthy(),
    );
    expect(screen.queryByRole('menuitem', { name: 'Copy or move to …' })).toBeNull();
  });
});

const targets: PickerTarget[] = [
  { key: 'vault-1', label: 'Notes', depth: 0, icon: <span data-testid="icon-0" /> },
  { key: 'vault-1/docs', label: 'Docs', depth: 1, icon: <span data-testid="icon-1" /> },
];

function renderPicker(props: Partial<Parameters<typeof TransferPicker>[0]> = {}) {
  const onPick = props.onPick ?? vi.fn();
  const onCancel = props.onCancel ?? vi.fn();
  renderWithProviders(
    <TransferPicker
      anchor={{ left: 30, top: 90 }}
      targets={props.targets ?? targets}
      onPick={onPick}
      onCancel={onCancel}
    />,
  );
  return { onPick, onCancel };
}

function picker(): HTMLElement {
  return screen.getByRole('menu', { name: 'Copy or move to …' });
}

describe('TransferPicker (card V10)', () => {
  it('lists the legal targets and Enter picks the first (highlighted) one', () => {
    const { onPick } = renderPicker();
    const rows = within(picker()).getAllByRole('menuitem');
    expect(rows.map((row) => row.textContent)).toEqual(['Notes', 'Docs']);
    expect(rows[0]?.getAttribute('data-picked')).toBe('true');
    expect(rows[1]?.getAttribute('data-picked')).toBe('false');
    // Indentation follows the tree depth.
    expect((rows[1] as HTMLElement).style.paddingLeft).toBe('24px');

    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(onPick).toHaveBeenCalledWith('vault-1');
  });

  it('ArrowDown moves the highlight, Enter picks the highlighted row', () => {
    const { onPick } = renderPicker();
    fireEvent.keyDown(document.body, { key: 'ArrowDown' });
    expect(within(picker()).getAllByRole('menuitem')[1]?.getAttribute('data-picked')).toBe('true');
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(onPick).toHaveBeenCalledWith('vault-1/docs');

    // Home jumps back to the first row.
    fireEvent.keyDown(document.body, { key: 'Home' });
    expect(within(picker()).getAllByRole('menuitem')[0]?.getAttribute('data-picked')).toBe('true');
  });

  it('a mouse click on a row picks exactly that target', () => {
    const { onPick } = renderPicker();
    fireEvent.click(within(picker()).getByRole('menuitem', { name: 'Docs' }));
    expect(onPick).toHaveBeenCalledWith('vault-1/docs');
  });

  it('Escape cancels the picker', () => {
    const { onPick, onCancel } = renderPicker();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onPick).not.toHaveBeenCalled();
  });

  it('an empty target list says so and Enter picks nothing', () => {
    const { onPick } = renderPicker({ targets: [] });
    expect(within(picker()).getByText('No valid targets.')).toBeTruthy();
    expect(within(picker()).queryAllByRole('menuitem')).toHaveLength(0);
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(onPick).not.toHaveBeenCalled();
  });

  it('anchors the list at the given viewport position', () => {
    renderPicker();
    expect(picker().style.left).toBe('30px');
    expect(picker().style.top).toBe('90px');
  });
});
