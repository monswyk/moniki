// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { TransferCheck } from '../../src/web/api/transfers';
import { TransferDialog } from '../../src/web/components/TransferDialog';
import { installCleanup, renderWithProviders } from './helpers';

installCleanup();

/**
 * Card V10: the drop dialog (VaultDrop.dc.html). Copy is preselected and
 * Enter accepts it, Esc cancels, Move only exists when the check allows it,
 * the check run's notes render as the loss list, and the sub-pages toggle
 * appears only for sources that have sub-pages.
 */

function checkFixture(overrides: Partial<TransferCheck> = {}): TransferCheck {
  return {
    direction: 'pageToVault',
    sourceTitle: 'Alpha Page',
    targetTitle: 'Notes',
    suggestedName: 'Alpha Page',
    hasSubPages: false,
    canMove: true,
    notes: [],
    ...overrides,
  };
}

interface Handlers {
  onCopy: () => void;
  onMove: () => void;
  onCancel: () => void;
  onToggleSubPages: (value: boolean) => void;
}

function renderDialog(
  check: TransferCheck,
  anchor: { left: number; top: number } = { left: 240, top: 180 },
  overrides: Partial<Handlers> & { pending?: boolean; includeSubPages?: boolean } = {},
): Handlers {
  const handlers: Handlers = {
    onCopy: vi.fn(),
    onMove: vi.fn(),
    onCancel: vi.fn(),
    onToggleSubPages: vi.fn(),
    ...overrides,
  };
  renderWithProviders(
    <TransferDialog
      check={check}
      anchor={anchor}
      pending={overrides.pending ?? false}
      includeSubPages={overrides.includeSubPages ?? false}
      onToggleSubPages={handlers.onToggleSubPages}
      onCopy={handlers.onCopy}
      onMove={handlers.onMove}
      onCancel={handlers.onCancel}
    />,
  );
  return handlers;
}

function dialog(): HTMLElement {
  return screen.getByRole('dialog');
}

describe('TransferDialog (card V10)', () => {
  it('preselects Copy: it is the first option and holds the focus', () => {
    renderDialog(checkFixture());
    const copy = screen.getByRole('button', { name: /Copy/ });
    const options = dialog().querySelectorAll('.transfer-dialog__option');
    expect(options[0]).toBe(copy);
    expect(document.activeElement).toBe(copy);
    // Direction hint + interpolated title of the page -> vault direction.
    expect(within(dialog()).getByText('Add «Alpha Page» to «Notes»')).toBeTruthy();
    expect(
      within(dialog()).getByText('The page becomes a markdown file in the vault.'),
    ).toBeTruthy();
    expect(within(copy).getByText('The page stays in the wiki.')).toBeTruthy();
  });

  it('Enter on the preselected Copy triggers onCopy', () => {
    const handlers = renderDialog(checkFixture());
    const copy = screen.getByRole('button', { name: /Copy/ });
    fireEvent.keyDown(copy, { key: 'Enter' });
    expect(handlers.onCopy).toHaveBeenCalledTimes(1);
    expect(handlers.onMove).not.toHaveBeenCalled();
    // An Enter elsewhere (e.g. on the Cancel button) must not copy.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Enter' });
    expect(handlers.onCopy).toHaveBeenCalledTimes(1);
  });

  it('Escape triggers onCancel', () => {
    const handlers = renderDialog(checkFixture());
    fireEvent.keyDown(dialog(), { key: 'Escape' });
    expect(handlers.onCancel).toHaveBeenCalledTimes(1);
    expect(handlers.onCopy).not.toHaveBeenCalled();
  });

  it('clicking Move triggers onMove when the check allows moving', () => {
    const handlers = renderDialog(checkFixture({ canMove: true }));
    fireEvent.click(screen.getByRole('button', { name: /Move/ }));
    expect(handlers.onMove).toHaveBeenCalledTimes(1);
    expect(handlers.onCopy).not.toHaveBeenCalled();
  });

  it('offers no Move button when the check forbids it, Enter still copies', () => {
    const handlers = renderDialog(checkFixture({ canMove: false }));
    expect(screen.queryByRole('button', { name: /Move/ })).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: /Copy/ }), { key: 'Enter' });
    expect(handlers.onCopy).toHaveBeenCalledTimes(1);
  });

  it('renders the loss notes of the check result', () => {
    renderDialog(
      checkFixture({
        notes: [
          { code: 'comments', count: 2 },
          { code: 'columnsStacked', count: 3 },
          { code: 'frontmatterDropped' },
        ],
      }),
    );
    const notes = dialog().querySelector('.transfer-dialog__notes');
    expect(notes).not.toBeNull();
    expect(within(dialog()).getByText('2 comments stay with the wiki page.')).toBeTruthy();
    expect(within(dialog()).getByText('3 multi-column blocks become stacked.')).toBeTruthy();
    expect(within(dialog()).getByText('The file frontmatter is dropped.')).toBeTruthy();
  });

  it('shows the sub-pages toggle only when the check reports sub-pages', () => {
    const without = renderDialog(checkFixture({ hasSubPages: false }));
    expect(screen.queryByRole('checkbox')).toBeNull();
    cleanup();

    const handlers = renderDialog(checkFixture({ hasSubPages: true }), undefined, {
      onToggleSubPages: without.onToggleSubPages,
    });
    const checkbox = screen.getByRole('checkbox');
    expect(within(dialog()).getByText('Include sub-pages')).toBeTruthy();
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    fireEvent.click(checkbox);
    expect(handlers.onToggleSubPages).toHaveBeenCalledWith(true);
  });

  it('reflects includeSubPages on the checkbox', () => {
    renderDialog(checkFixture({ hasSubPages: true }), undefined, { includeSubPages: true });
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
  });

  it('positions the dialog at the anchor and keeps it inside the viewport', () => {
    renderDialog(checkFixture(), { left: 240, top: 180 });
    expect(dialog().style.left).toBe('240px');
    expect(dialog().style.top).toBe('180px');

    // A far-right/far-bottom anchor clamps back into the viewport.
    renderDialog(checkFixture(), { left: 99999, top: 99999 });
    const clamped = screen.getAllByRole('dialog').at(-1);
    expect(clamped?.style.left).toBe(`${window.innerWidth - 340 - 12}px`);
    expect(clamped?.style.top).toBe(`${window.innerHeight - 320}px`);
  });

  it('disables every action while a transfer is pending', () => {
    const handlers = renderDialog(checkFixture(), undefined, { pending: true });
    // The Cancel button carries the working label while pending.
    expect(screen.getByRole('button', { name: 'Transferring…' })).toBeTruthy();
    const buttons = [...dialog().querySelectorAll('button')];
    expect(buttons.length).toBe(3); // copy, move, cancel
    for (const button of buttons) {
      expect(button.disabled).toBe(true);
    }
    fireEvent.click(screen.getByRole('button', { name: /Copy/ }));
    expect(handlers.onCopy).not.toHaveBeenCalled();
  });
});
