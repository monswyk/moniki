import type { DragEndEvent, DragOverEvent, DragStartEvent } from '@dnd-kit/core';

/**
 * Card V10: spaces and vaults share ONE DndContext (NavTree owns it), so a
 * row can leave its tree at the divider. Each tree keeps its own registries;
 * the vault side exposes this small API so the spaces side can classify
 * foreign draggables, forward their events and read drop targets. Keeping
 * the surface to these six verbs means both trees stay independently
 * testable and the existing same-area move logic is untouched.
 */
export interface VaultCrossApi {
  /** A vault row owns this draggable id. */
  ownsDraggable(id: string): boolean;
  /** Ghost description for the shared DragOverlay. */
  describe(
    id: string,
  ): { kind: 'folder' | 'file' | 'attachment'; title: string; vaultId: string } | null;
  /** Forwarded DndContext events for vault-owned draggables. */
  onDragStart(event: DragStartEvent): void;
  onDragOver(event: DragOverEvent): void;
  /** Ends a vault-owned drag whose pointer was over a VAULT row. */
  onDragEnd(event: DragEndEvent): void;
  /** Ends any vault-side drag state (foreign drop, cancel). */
  cancel(): void;
  /** Vault rows a wiki PAGE may be dropped on (empty when no vault area). */
  targetsForPage(): Set<string>;
  /** Drop-target info of a vault row. */
  targetInfo(id: string): { vaultId: string; parentId: string | null } | null;
  /** Drives the dashed/invalid framing of vault rows during a SPACE drag. */
  setForeignDrag(activeId: string | null, valid?: ReadonlySet<string>): void;
  /** Keyboard picker entries: the visible writable vault rows. */
  listTargets(): {
    key: string;
    label: string;
    depth: number;
    vaultId: string;
    parentId: string | null;
  }[];
}

/** What the spaces side reports about its own active row for the cross check. */
export function pageDragIsValidVaultTarget(nodeType: string): boolean {
  // Only pages become files (card V10 task 1: the source is a page).
  return nodeType === 'page';
}
