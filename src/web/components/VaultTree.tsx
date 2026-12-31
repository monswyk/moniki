/**
 * The "Vaults" area of the left tree (card V7, spec 13 + spec 10 §1–§3):
 * a collapsible area under the spaces, one lazy branch per vault, and the
 * lightweight interaction vocabulary of the spaces tree reused verbatim —
 * same row classes, same data attributes and roles (so the keyboard roving
 * of NavTree walks both areas), same inline create/rename fields, same
 * context menu and drop framing.
 *
 * Deliberate boundaries of card V7: drops only land INSIDE a folder or on a
 * vault root (alphabetical target — no before/after lines), moves between
 * vaults are regular moves (the server checks write rights on both sides).
 * Card V10 lifted the last boundary: the DndContext now lives in NavTree
 * and spans both areas, so rows can cross the divider (copy/move transfer);
 * the vault side answers the spaces side through the VaultCrossApi.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type ReactElement,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import {
  useDraggable,
  useDroppable,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import type { VaultCrossApi } from './cross-drag';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../api/client';
import {
  canWriteVault,
  createVault,
  createVaultFile,
  createVaultFolder,
  deleteVaultNode,
  isVaultAdmin,
  moveVaultNode,
  protectVaultNode,
  renameVaultNode,
  useVaultTree,
  vaultDisplayName,
  vaultTreeQueryKey,
  vaultWriteName,
  vaultsQueryKey,
  type VaultNodeRow,
  type VaultRole,
  type VaultRow,
} from '../api/vaults';
import { vaultAttachmentUrl, vaultFileHref } from '../routes';
import { readItem, STORAGE_KEYS, writeItem } from '../storage';
import {
  IconChevron,
  IconLock,
  IconMore,
  IconPlus,
  IconVault,
  IconVaultFile,
  IconVaultFolder,
  VaultNodeIcon,
} from './icons';
import { ContextMenu, type MenuLeaf } from './context-menu';
import { CreateField, RenameField } from './node-actions';
import { useToast } from './toast';

/** Natural (numeric-aware) alphabetical order — folders first, then files
 * and attachments, each by displayed name (card V7: "folders first then
 * files, both alphabetical in natural number order"). */
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function compareVaultRows(a: VaultNodeRow, b: VaultNodeRow): number {
  const folderOrder = Number(a.kind !== 'folder') - Number(b.kind !== 'folder');
  if (folderOrder !== 0) {
    return folderOrder;
  }
  return collator.compare(vaultDisplayName(a), vaultDisplayName(b));
}

export function sortVaultRows(nodes: VaultNodeRow[]): VaultNodeRow[] {
  return [...nodes].sort(compareVaultRows);
}

/** A registered drop target: the vault root (parentId null) or a folder.
 * `writable` already folds in the role and the protected-chain gate,
 * `ancestorIds` includes the node itself (drop-into-subtree check). */
interface TargetEntry {
  vaultId: string;
  parentId: string | null;
  writable: boolean;
  ancestorIds: readonly string[];
  /** Row label for the keyboard target picker (card V10 task 6). */
  label: string;
}

interface DragEntry {
  vaultId: string;
  kind: VaultNodeRow['kind'];
  title: string;
}

/** Live keyboard entry for F2 / context menu (the spaces registry in
 * NavTree only knows its own node-action contexts). */
interface RowRecord {
  vaultId: string;
  node: VaultNodeRow;
  title: string;
  renamable: boolean;
  menuEntries: () => MenuLeaf[];
}

interface DraftState {
  vaultId: string;
  parentId: string | null;
  kind: 'file' | 'folder';
}

interface RenameState {
  vaultId: string;
  nodeId: string;
  node: VaultNodeRow;
}

interface DeleteState {
  vaultId: string;
  nodeId: string;
  title: string;
  x: number;
  y: number;
}

interface MenuState {
  x: number;
  y: number;
  label: string;
  opener: HTMLElement;
  entries: MenuLeaf[];
}

interface VaultActions {
  tenantKey: string;
  isExpanded: (id: string) => boolean;
  toggle: (id: string) => void;
  ensureExpanded: (id: string) => void;
  currentVaultId: string | undefined;
  currentNodeId: string | undefined;
  focusId: string | undefined;
  setFocusId: (id: string) => void;
  firstRowId: string | undefined;
  draft: DraftState | null;
  createPending: boolean;
  createError: string | null;
  startCreate: (vaultId: string, parentId: string | null, kind: 'file' | 'folder') => void;
  commitCreate: (name: string) => void;
  cancelCreate: () => void;
  renaming: RenameState | null;
  renamePending: boolean;
  renameError: string | null;
  startRename: (vaultId: string, node: VaultNodeRow) => void;
  commitRename: (name: string) => void;
  cancelRename: () => void;
  openDelete: (state: DeleteState) => void;
  menu: MenuState | null;
  openMenu: (menu: MenuState) => void;
  closeMenu: () => void;
  roleOf: (vaultId: string) => VaultRole | undefined;
  invalidateTree: (vaultId: string) => void;
  registerTarget: (id: string, entry: TargetEntry) => void;
  unregisterTarget: (id: string) => void;
  registerDraggable: (id: string, entry: DragEntry) => void;
  unregisterDraggable: (id: string) => void;
  rowIndex: RefObject<Map<string, RowRecord>>;
  dragId: string | undefined;
  validTargets: ReadonlySet<string>;
  overId: string | undefined;
  /** Card V10: while a wiki page is dragged, vault rows frame themselves
   * dashed from this foreign set (roots and writable folders only). */
  foreignActive: boolean;
  foreignValid: ReadonlySet<string>;
  /** Card V10 task 6: the file menu's "Copy or move to …"; NavTree renders
   * the picker, so the vault side only reports the request. */
  onTransferRequest?: (source: { vaultId: string; nodeId: string; title: string }) => void;
}

const VaultActionsContext = createContext<VaultActions | null>(null);

function useVaultActions(): VaultActions {
  const actions = useContext(VaultActionsContext);
  if (actions === null) {
    throw new Error('VaultTree rows must render inside <VaultTree>');
  }
  return actions;
}

/** The derived tree shape of one vault branch, computed ONCE per vault
 * (a 2000-file vault must stay smooth — folder levels never recompute it). */
interface VaultData {
  vaultId: string;
  childrenOf: Map<string | null, VaultNodeRow[]>;
  chainOf: Map<string, string[]>;
  protectedChainOf: Map<string, boolean>;
  role: VaultRole;
  writable: boolean;
}

const VaultDataContext = createContext<VaultData | null>(null);

function useVaultData(): VaultData {
  const data = useContext(VaultDataContext);
  if (data === null) {
    throw new Error('VaultTree rows must render inside their vault branch');
  }
  return data;
}

const EMPTY_SET: ReadonlySet<string> = new Set<string>();

export interface VaultTreeProps {
  tenantKey: string;
  tenantAdmin: boolean;
  vaults: VaultRow[];
  isExpanded: (id: string) => boolean;
  toggle: (id: string) => void;
  ensureExpanded: (id: string) => void;
  currentVaultId: string | undefined;
  currentNodeId: string | undefined;
  /** Card V10: the shared DndContext lives in NavTree; the vault side
   * registers its cross-drag API here so the spaces side can forward
   * events and read drop targets. */
  crossApiRef: MutableRefObject<VaultCrossApi | null>;
  /** Card V10 task 6: context menu "Copy or move to …" on a vault file —
   * the picker itself belongs to NavTree (it lists the wiki rows). */
  onTransferRequest: (source: { vaultId: string; nodeId: string; title: string }) => void;
}

/**
 * The whole vaults area: a collapsible header with the tenant-admin "+" for
 * a new vault, then one branch per vault. Expansion state flows through the
 * NavTree store (shared with the spaces), so persistence and keyboard
 * expansion behave identically in both areas.
 */
export function VaultTree({
  tenantKey,
  tenantAdmin,
  vaults,
  isExpanded,
  toggle,
  ensureExpanded,
  currentVaultId,
  currentNodeId,
  crossApiRef,
  onTransferRequest,
}: VaultTreeProps): ReactElement {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [collapsed, setCollapsed] = useState<boolean>(
    () => readItem(STORAGE_KEYS.treeAreaVaults) === '1',
  );
  // A route into a vault file opens the area again (spec 10 §1: the current
  // path opens automatically, and the area is part of that path).
  useEffect(() => {
    if (currentNodeId !== undefined) {
      setCollapsed(false);
    }
  }, [currentNodeId]);
  const toggleArea = (): void => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        writeItem(STORAGE_KEYS.treeAreaVaults, next ? '1' : '0');
      } catch {
        // Private-mode storage failures are never worth crashing the tree.
      }
      return next;
    });
  };
  // Collapsed branches would leave the drag registry empty on the target
  // side; the area keeps its children mounted only while open.

  const [vaultDraft, setVaultDraft] = useState(false);
  const [vaultPending, setVaultPending] = useState(false);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const commitVault = (name: string): void => {
    setVaultPending(true);
    setVaultError(null);
    void createVault(name)
      .then(() => {
        setVaultDraft(false);
        setVaultPending(false);
        void queryClient.invalidateQueries({ queryKey: vaultsQueryKey });
      })
      .catch((error: unknown) => {
        setVaultPending(false);
        setVaultError(error instanceof ApiError ? error.message : t('tree:error'));
      });
  };

  const [draft, setDraft] = useState<DraftState | null>(null);
  const [createPending, setCreatePending] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const startCreate = (vaultId: string, parentId: string | null, kind: 'file' | 'folder'): void => {
    setDraft({ vaultId, parentId, kind });
    setCreateError(null);
    ensureExpanded(vaultId);
    if (parentId !== null) {
      ensureExpanded(parentId);
    }
  };
  const cancelCreate = (): void => {
    setDraft(null);
    setCreateError(null);
  };
  const commitCreate = (name: string): void => {
    if (draft === null) {
      return;
    }
    const target = draft;
    setCreatePending(true);
    setCreateError(null);
    const request =
      target.kind === 'folder'
        ? createVaultFolder(target.vaultId, target.parentId, name)
        : createVaultFile(target.vaultId, target.parentId, vaultWriteName(name));
    void request
      .then(() => {
        setDraft(null);
        setCreatePending(false);
        void queryClient.invalidateQueries({ queryKey: vaultTreeQueryKey(target.vaultId) });
      })
      .catch((error: unknown) => {
        // The reason (taken name, forbidden characters, protected zone)
        // stays AT the input field (spec 10 §2, card V7).
        setCreatePending(false);
        setCreateError(error instanceof ApiError ? error.message : t('tree:error'));
      });
  };

  const [renaming, setRenaming] = useState<RenameState | null>(null);
  const [renamePending, setRenamePending] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const startRename = (vaultId: string, node: VaultNodeRow): void => {
    setRenaming({ vaultId, nodeId: node.id, node });
    setRenameError(null);
  };
  const cancelRename = (): void => {
    setRenaming(null);
    setRenameError(null);
  };
  const commitRename = (display: string): void => {
    if (renaming === null) {
      return;
    }
    const target = renaming;
    setRenamePending(true);
    setRenameError(null);
    const stored = target.node.kind === 'file' ? vaultWriteName(display) : display;
    void renameVaultNode(target.vaultId, target.nodeId, stored)
      .then(() => {
        setRenaming(null);
        setRenamePending(false);
        void queryClient.invalidateQueries({ queryKey: vaultTreeQueryKey(target.vaultId) });
      })
      .catch((error: unknown) => {
        setRenamePending(false);
        setRenameError(error instanceof ApiError ? error.message : t('tree:error'));
      });
  };

  const [del, setDel] = useState<DeleteState | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const openDelete = (state: DeleteState): void => {
    setDel(state);
  };
  const confirmDelete = (): void => {
    if (del === null) {
      return;
    }
    const target = del;
    setDeletePending(true);
    void deleteVaultNode(target.vaultId, target.nodeId)
      .then(() => {
        setDel(null);
        setDeletePending(false);
        toast({ text: t('tree:deleted') });
        void queryClient.invalidateQueries({ queryKey: vaultTreeQueryKey(target.vaultId) });
      })
      .catch((error: unknown) => {
        setDeletePending(false);
        setDel(null);
        toast({ text: error instanceof ApiError ? error.message : t('tree:error') });
      });
  };

  const [menu, setMenu] = useState<MenuState | null>(null);
  const openMenu = (state: MenuState): void => {
    setMenu(state);
  };
  const closeMenu = (): void => {
    setMenu(null);
  };

  const targets = useRef(new Map<string, TargetEntry>());
  const draggables = useRef(new Map<string, DragEntry>());
  const registerTarget = useCallback((id: string, entry: TargetEntry): void => {
    targets.current.set(id, entry);
  }, []);
  const unregisterTarget = useCallback((id: string): void => {
    targets.current.delete(id);
  }, []);
  const registerDraggable = useCallback((id: string, entry: DragEntry): void => {
    draggables.current.set(id, entry);
  }, []);
  const unregisterDraggable = useCallback((id: string): void => {
    draggables.current.delete(id);
  }, []);
  const invalidateTree = useCallback(
    (vaultId: string): void => {
      void queryClient.invalidateQueries({ queryKey: vaultTreeQueryKey(vaultId) });
    },
    [queryClient],
  );

  const [drag, setDrag] = useState<{ id: string; entry: DragEntry; valid: Set<string> } | null>(
    null,
  );
  const [overId, setOverId] = useState<string | undefined>(undefined);
  // Card V10: while a SPACES row is dragged, NavTree tells the vault side
  // which rows it may land on; the rows frame themselves dashed from this.
  const [foreignDrag, setForeignDrag] = useState<{ id: string; valid: Set<string> } | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;

  const validFor = (entry: DragEntry, activeId: string): Set<string> => {
    const valid = new Set<string>();
    for (const [id, target] of targets.current) {
      if (id === activeId || !target.writable) {
        continue;
      }
      // Same vault: never into itself or its own subtree (the server
      // re-checks). Cross vault: any folder or root the actor may write in
      // — a subtree moves whole (card V7).
      if (target.vaultId === entry.vaultId && target.ancestorIds.includes(activeId)) {
        continue;
      }
      valid.add(id);
    }
    return valid;
  };

  const onDragStart = (event: DragStartEvent): void => {
    const id = String(event.active.id);
    const entry = draggables.current.get(id);
    if (entry === undefined) {
      return;
    }
    setDrag({ id, entry, valid: validFor(entry, id) });
  };

  const onDragOver = (event: DragOverEvent): void => {
    setOverId(event.over === null ? undefined : String(event.over.id));
  };

  const onDragEnd = (event: DragEndEvent): void => {
    // The shared context calls this through the cross-drag API, whose memo
    // closure is created once — read the live drag from the ref, not from
    // the state of the render this closure came from.
    const active = dragRef.current;
    setDrag(null);
    setOverId(undefined);
    if (active === null || event.over === null) {
      return;
    }
    const overKey = String(event.over.id);
    const target = targets.current.get(overKey);
    if (target === undefined || !active.valid.has(overKey)) {
      toast({ text: t('tree:dropRejected') });
      return;
    }
    const crossVault = target.vaultId !== active.entry.vaultId;
    void moveVaultNode(
      active.entry.vaultId,
      active.id,
      target.parentId,
      crossVault ? target.vaultId : undefined,
    )
      .then(() => {
        toast({ text: t('tree:moved') });
        invalidateTree(active.entry.vaultId);
        if (crossVault) {
          invalidateTree(target.vaultId);
        }
      })
      .catch((error: unknown) => {
        toast({ text: error instanceof ApiError ? error.message : t('tree:moveFailed') });
      });
  };

  // --- Card V10: the cross-drag API the shared DndContext in NavTree drives.
  const crossApi = useMemo<VaultCrossApi>(
    () => ({
      ownsDraggable: (id) => draggables.current.has(id),
      describe: (id) => {
        const entry = draggables.current.get(id);
        return entry === undefined
          ? null
          : { kind: entry.kind, title: entry.title, vaultId: entry.vaultId };
      },
      onDragStart: (event) => onDragStart(event),
      onDragOver: (event) => onDragOver(event),
      onDragEnd: (event) => onDragEnd(event),
      cancel: () => {
        setDrag(null);
        setOverId(undefined);
        setForeignDrag(null);
      },
      targetsForPage: () => {
        const valid = new Set<string>();
        for (const [id, target] of targets.current) {
          if (target.writable) {
            valid.add(id);
          }
        }
        return valid;
      },
      targetInfo: (id) => {
        const target = targets.current.get(id);
        return target === undefined ? null : { vaultId: target.vaultId, parentId: target.parentId };
      },
      setForeignDrag: (activeId, valid) => {
        setForeignDrag(activeId === null ? null : { id: activeId, valid: new Set(valid ?? []) });
        if (activeId === null) {
          setOverId(undefined);
        }
      },
      listTargets: () => {
        const out: {
          key: string;
          label: string;
          depth: number;
          vaultId: string;
          parentId: string | null;
        }[] = [];
        for (const [id, target] of targets.current) {
          if (target.writable) {
            out.push({
              key: id,
              label: target.label,
              depth: target.ancestorIds.length,
              vaultId: target.vaultId,
              parentId: target.parentId,
            });
          }
        }
        return out;
      },
    }),
    // The handlers close over refs and stable setters only; nothing else
    // may go stale.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    crossApiRef.current = crossApi;
    return () => {
      if (crossApiRef.current === crossApi) {
        crossApiRef.current = null;
      }
    };
  }, [crossApi, crossApiRef]);

  const [focusId, setFocusId] = useState<string | undefined>(undefined);
  const roleMap = useMemo(() => {
    const map = new Map<string, VaultRole>();
    for (const vault of vaults) {
      map.set(vault.id, vault.role);
    }
    return map;
  }, [vaults]);
  const rowIndex = useRef(new Map<string, RowRecord>());

  const actions: VaultActions = {
    tenantKey,
    isExpanded,
    toggle,
    ensureExpanded,
    currentVaultId,
    currentNodeId,
    focusId,
    setFocusId,
    firstRowId: vaults[0]?.id,
    draft,
    createPending,
    createError,
    startCreate,
    commitCreate,
    cancelCreate,
    renaming,
    renamePending,
    renameError,
    startRename,
    commitRename,
    cancelRename,
    openDelete,
    menu,
    openMenu,
    closeMenu,
    roleOf: (vaultId) => roleMap.get(vaultId),
    invalidateTree,
    registerTarget,
    unregisterTarget,
    registerDraggable,
    unregisterDraggable,
    rowIndex,
    dragId: drag?.id,
    validTargets: drag?.valid ?? EMPTY_SET,
    overId,
    foreignActive: foreignDrag !== null,
    foreignValid: foreignDrag?.valid ?? EMPTY_SET,
    onTransferRequest,
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    // The Alt+arrow moves run against the SPACES registry only — a vault
    // row must never leak into them (spec 10 §3 keeps working untouched).
    if (event.altKey && event.key.startsWith('Arrow')) {
      event.stopPropagation();
      return;
    }
    if (
      event.key === 'F2' ||
      (event.shiftKey && event.key === 'F10') ||
      event.key === 'ContextMenu'
    ) {
      const active = document.activeElement;
      const row =
        active instanceof HTMLElement ? active.closest<HTMLElement>('[data-vault-row]') : null;
      const id = row?.dataset.nodeId;
      const record = id !== undefined ? rowIndex.current.get(id) : undefined;
      if (row === null || id === undefined || record === undefined) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'F2') {
        if (record.renamable) {
          startRename(record.vaultId, record.node);
        }
        return;
      }
      const entries = record.menuEntries();
      if (entries.length > 0) {
        const rect = row.getBoundingClientRect();
        openMenu({
          x: rect.left + 16,
          y: rect.bottom,
          label: t('tree:actionsFor', { title: record.title }),
          opener: row,
          entries,
        });
      }
    }
  };

  return (
    <VaultActionsContext.Provider value={actions}>
      <div className="vault-tree" onKeyDown={onKeyDown}>
        <div className="tree-header tree-area-header">
          <button
            type="button"
            className="tree-area-toggle"
            aria-expanded={!collapsed}
            onClick={toggleArea}
          >
            <IconChevron />
            <span className="tree-header__title">{t('tree:areaVaults')}</span>
          </button>
          {tenantAdmin && (
            <button
              type="button"
              className="tree-add tree-add--visible"
              aria-label={t('tree:newVault')}
              onClick={() => {
                setVaultDraft(true);
                setVaultError(null);
              }}
            >
              <IconPlus />
            </button>
          )}
        </div>
        {!collapsed && (
          // Card V10: no own DndContext — the shared context in NavTree
          // spans both areas, so the rows' useDraggable/useDroppable hooks
          // register there and the drag handlers arrive via the crossApi.
          <ul className="tree" role="tree" aria-label={t('tree:areaVaults')}>
            {vaultDraft && (
              <li className="tree-node" role="none">
                <div
                  className="tree-row tree-row--draft"
                  data-draft="1"
                  style={{ paddingLeft: '10px' }}
                >
                  <span className="tree-twirl tree-twirl--leaf" aria-hidden="true" />
                  <CreateField
                    initial={t('tree:newVault')}
                    pending={vaultPending}
                    error={vaultError}
                    onCommit={commitVault}
                    onCancel={() => {
                      setVaultDraft(false);
                      setVaultError(null);
                    }}
                  />
                </div>
              </li>
            )}
            {vaults.map((vault) => (
              <VaultBranch key={vault.id} vault={vault} />
            ))}
          </ul>
        )}
        {menu !== null &&
          createPortal(
            <ContextMenu
              entries={menu.entries}
              x={menu.x}
              y={menu.y}
              label={menu.label}
              opener={menu.opener}
              onClose={closeMenu}
            />,
            document.body,
          )}
        {del !== null && (
          <DeleteVaultPopover
            state={del}
            pending={deletePending}
            onCancel={() => setDel(null)}
            onConfirm={confirmDelete}
          />
        )}
      </div>
    </VaultActionsContext.Provider>
  );
}

/** One vault: root row + lazily loaded, derived children (computed once). */
function VaultBranch({ vault }: { vault: VaultRow }): ReactElement {
  const actions = useVaultActions();
  const { t } = useTranslation();
  const routeActive = actions.currentVaultId === vault.id;
  const open = actions.isExpanded(vault.id) || routeActive;
  const tree = useVaultTree(vault.id, open);
  const nodes = useMemo(() => tree.data?.nodes ?? [], [tree.data]);

  const data = useMemo<VaultData>(() => {
    const byId = new Map<string, VaultNodeRow>();
    for (const node of nodes) {
      byId.set(node.id, node);
    }
    const childrenOf = new Map<string | null, VaultNodeRow[]>();
    for (const node of nodes) {
      const list = childrenOf.get(node.parentId) ?? [];
      list.push(node);
      childrenOf.set(node.parentId, list);
    }
    for (const list of childrenOf.values()) {
      list.sort(compareVaultRows);
    }
    const chainOf = new Map<string, string[]>();
    const protectedChainOf = new Map<string, boolean>();
    // Parents precede children in the breadth-first tree answer, so one
    // pass resolves every chain from its parent's already-known values.
    for (const node of nodes) {
      const parentChain = node.parentId === null ? [] : (chainOf.get(node.parentId) ?? []);
      chainOf.set(node.id, [...parentChain, node.id]);
      const parentProtected =
        node.parentId === null ? false : (protectedChainOf.get(node.parentId) ?? false);
      protectedChainOf.set(node.id, node.protected || parentProtected);
    }
    return {
      vaultId: vault.id,
      childrenOf,
      chainOf,
      protectedChainOf,
      role: vault.role,
      writable: canWriteVault(vault.role),
    };
  }, [nodes, vault.id, vault.role]);

  // Automatic opening of the current path (spec 10 §1): once the branch is
  // loaded, the chain down to the routed file expands and the row scrolls
  // into view (jsdom has no scrollIntoView — guarded like NavTree).
  const containerRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!routeActive || actions.currentNodeId === undefined) {
      return;
    }
    const chain = data.chainOf.get(actions.currentNodeId);
    if (chain === undefined) {
      return;
    }
    actions.ensureExpanded(vault.id);
    for (const id of chain) {
      actions.ensureExpanded(id);
    }
    const row = containerRef.current?.querySelector<HTMLElement>(
      `.tree-row[data-node-id="${actions.currentNodeId}"]`,
    );
    // querySelector misses (`null`) and a detached branch (`undefined`).
    if (row !== null && row !== undefined && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' });
    }
  }, [routeActive, actions, data, vault.id]);

  return (
    <VaultDataContext.Provider value={data}>
      <li className="tree-node" role="none" ref={containerRef}>
        <VaultRow vaultId={vault.id} vaultName={vault.name} node={null} depth={1} />
        {open && (
          <ul className="tree-children" role="group">
            {tree.isPending ? (
              <li className="tree-status" data-testid="vault-tree-status">
                {t('tree:loading')}
              </li>
            ) : tree.isError ? (
              <li className="tree-status" data-testid="vault-tree-status">
                {t('tree:error')}{' '}
                <button type="button" className="btn btn--icon" onClick={() => void tree.refetch()}>
                  {t('tree:retry')}
                </button>
              </li>
            ) : (
              <VaultChildrenAt parentId={null} depth={2} />
            )}
          </ul>
        )}
      </li>
    </VaultDataContext.Provider>
  );
}

/** Children of one open parent (vault root: parentId null; folder below). */
function VaultChildrenAt({
  parentId,
  depth,
}: {
  parentId: string | null;
  depth: number;
}): ReactElement | null {
  const data = useVaultData();
  const actions = useVaultActions();
  const children = data.childrenOf.get(parentId) ?? [];
  const draftHere =
    actions.draft !== null &&
    actions.draft.vaultId === data.vaultId &&
    actions.draft.parentId === parentId;
  if (children.length === 0 && !draftHere) {
    return null;
  }
  return (
    <>
      {draftHere && <VaultDraftRow depth={depth} />}
      {children.map((node) => (
        <VaultRow key={node.id} vaultId={data.vaultId} node={node} depth={depth} />
      ))}
    </>
  );
}

/** The inline-create draft row inside a vault (spec 10 §2). */
function VaultDraftRow({ depth }: { depth: number }): ReactElement {
  const actions = useVaultActions();
  const { t } = useTranslation();
  // Like the spaces draft, the field starts with the requested kind as its
  // placeholder name (and keeps the input labelled).
  const initial = actions.draft?.kind === 'folder' ? t('tree:newFolder') : t('tree:newFile');
  return (
    <li className="tree-node" role="none">
      <div
        className="tree-row tree-row--draft"
        data-draft="1"
        data-type={actions.draft?.kind ?? 'file'}
        style={{ paddingLeft: depth === 1 ? '10px' : `${8 + (depth - 1) * 22}px` }}
      >
        <span className="tree-twirl tree-twirl--leaf" aria-hidden="true" />
        <CreateField
          initial={initial}
          pending={actions.createPending}
          error={actions.createError}
          onCommit={actions.commitCreate}
          onCancel={actions.cancelCreate}
        />
      </div>
    </li>
  );
}

/** One row: the vault root (node === null) or a folder/file/attachment. */
function VaultRow({
  vaultId,
  vaultName,
  node,
  depth,
}: {
  vaultId: string;
  vaultName?: string;
  node: VaultNodeRow | null;
  depth: number;
}): ReactElement {
  const { t } = useTranslation();
  const actions = useVaultActions();
  const data = useVaultData();
  const toast = useToast();
  const isVaultRoot = node === null;
  const id = isVaultRoot ? vaultId : node.id;
  const title = isVaultRoot ? (vaultName ?? '') : vaultDisplayName(node);
  const hasChildren = isVaultRoot || node.kind === 'folder';
  const expanded = actions.isExpanded(id);
  const isCurrent = !isVaultRoot && actions.currentNodeId === node.id;
  const chainProtected = isVaultRoot ? false : (data.protectedChainOf.get(node.id) ?? false);
  const role = isVaultRoot ? (actions.roleOf(vaultId) ?? 'reader') : data.role;
  // Below a protected folder only vault admins write (spec 13 §6) — and a
  // write is also what rename, delete and dragging are (card V7).
  const writableRow = chainProtected ? isVaultAdmin(role) : data.writable;
  const canRename = !isVaultRoot && writableRow;
  const canDelete = !isVaultRoot && writableRow;

  const rowRef = useRef<HTMLDivElement>(null);
  const droppable = useDroppable({
    id,
    disabled: !isVaultRoot && node.kind !== 'folder' ? true : !writableRow,
  });
  const draggable = useDraggable({ id, disabled: isVaultRoot || !writableRow });

  useEffect(() => {
    if (isVaultRoot) {
      actions.registerTarget(id, {
        vaultId,
        parentId: null,
        writable: writableRow,
        ancestorIds: [],
        label: title,
      });
    } else if (node.kind === 'folder') {
      actions.registerTarget(id, {
        vaultId,
        // Dropping ON a folder lands INSIDE it: the drop target's parent is
        // the folder row's own id, not the folder's parent (that would move
        // the row one level up and look like a silent no-op).
        parentId: node.id,
        writable: writableRow,
        ancestorIds: data.chainOf.get(node.id) ?? [node.id],
        label: title,
      });
    }
    return () => {
      actions.unregisterTarget(id);
    };
  }, [actions, id, vaultId, isVaultRoot, node, writableRow, data]);
  useEffect(() => {
    if (isVaultRoot) {
      return;
    }
    actions.registerDraggable(id, { vaultId, kind: node.kind, title });
    return () => {
      actions.unregisterDraggable(id);
    };
  }, [actions, id, vaultId, isVaultRoot, node, title]);

  const menuEntries = (): MenuLeaf[] => {
    if (isVaultRoot || node === null) {
      return [];
    }
    const entries: MenuLeaf[] = [];
    if (canRename) {
      entries.push({
        id: 'rename',
        label: t('common:rename'),
        // Parity with the spaces menu (spec 10 §2): a selection closes the
        // menu — otherwise it would linger over the tree after the action.
        onSelect: () => {
          actions.closeMenu();
          actions.startRename(vaultId, node);
        },
      });
    }
    if (node.kind === 'folder' && isVaultAdmin(role)) {
      entries.push({
        id: 'protect',
        label: node.protected ? t('tree:lockUnprotect') : t('tree:lockProtect'),
        icon: <IconLock />,
        onSelect: () => {
          actions.closeMenu();
          void protectVaultNode(vaultId, node.id, !node.protected)
            .then(() => {
              actions.invalidateTree(vaultId);
            })
            .catch((error: unknown) => {
              // The row re-reads the true state; the refusal message rides
              // in the toast (server messages arrive translated).
              actions.invalidateTree(vaultId);
              toast({
                text: error instanceof ApiError ? error.message : t('tree:error'),
              });
            });
        },
      });
    }
    // Card V10 task 6 (keyboard/mouse-free path): a file can also cross the
    // divider from the menu — the picker lists exactly the rows a drop onto
    // them would have dashed.
    if (node.kind === 'file' && actions.onTransferRequest !== undefined) {
      entries.push({
        id: 'transfer',
        label: t('tree:transferTo'),
        onSelect: () => {
          actions.closeMenu();
          actions.onTransferRequest?.({ vaultId, nodeId: node.id, title });
        },
      });
    }
    if (canDelete) {
      entries.push({
        id: 'delete',
        label: t('common:delete'),
        danger: true,
        onSelect: () => {
          actions.closeMenu();
          const rect = rowRef.current?.getBoundingClientRect();
          actions.openDelete({
            vaultId,
            nodeId: node.id,
            title,
            x: rect !== undefined ? rect.left : 0,
            y: rect !== undefined ? rect.bottom + 2 : 0,
          });
        },
      });
    }
    return entries;
  };

  // Keyboard index (F2 / menu) for this row — live closure, re-registered
  // every render so its handlers always see the current state.
  useEffect(() => {
    if (isVaultRoot || node === null) {
      return;
    }
    actions.rowIndex.current.set(node.id, {
      vaultId,
      node,
      title,
      renamable: canRename,
      menuEntries,
    });
    return () => {
      actions.rowIndex.current.delete(node.id);
    };
  });

  const isTargetable = isVaultRoot
    ? writableRow
    : node !== null && node.kind === 'folder' && writableRow;
  const dragging = actions.dragId !== undefined;
  // Card V10: a dragged wiki page frames the legal vault rows from the
  // foreign set — files and attachments never cross the divider, and the
  // page may only land in a folder or on a root (spec 13 §10).
  const foreign = actions.foreignActive && !dragging;
  const dragClass =
    isTargetable && dragging
      ? actions.validTargets.has(id)
        ? ' drop-valid'
        : ' drop-invalid'
      : isTargetable && foreign
        ? actions.foreignValid.has(id)
          ? ' drop-valid'
          : ' drop-invalid'
        : '';
  const dropClass =
    actions.overId === id &&
    ((dragging && actions.validTargets.has(id)) || (foreign && actions.foreignValid.has(id)))
      ? ' drop-inside'
      : '';

  const renaming = !isVaultRoot && actions.renaming?.nodeId === node.id;
  const labelTabIndex =
    actions.focusId === undefined
      ? actions.firstRowId === id
        ? 0
        : -1
      : actions.focusId === id
        ? 0
        : -1;
  const showAdd = writableRow && (isVaultRoot || (node !== null && node.kind === 'folder'));
  const showMore =
    !isVaultRoot &&
    node !== null &&
    (canRename || canDelete || (node.kind === 'folder' && isVaultAdmin(role)));

  return (
    <li className="tree-node" role="none">
      <div
        ref={(el) => {
          rowRef.current = el;
          droppable.setNodeRef(el);
          // Both refs must point at the row: without the draggable's node
          // ref dnd-kit measures the active rect as null, runs no collision
          // detection and the drop lands on nothing (no `over`, no overlay).
          draggable.setNodeRef(el);
        }}
        className={`tree-row${isCurrent ? ' is-current' : ''}${dragClass}${dropClass}`}
        data-tree-row="1"
        data-vault-row="1"
        data-node-id={id}
        data-vault-id={vaultId}
        data-depth={depth}
        data-type={isVaultRoot ? 'vault' : node.kind}
        data-has-children={hasChildren ? '1' : '0'}
        style={{ paddingLeft: depth === 1 ? '10px' : `${8 + (depth - 1) * 22}px` }}
        // The same anchor-hijack as card B1 in the spaces tree: file titles
        // are Links, and anchors are natively draggable — the browser would
        // start its own HTML drag, the dnd-kit sensor would stop receiving
        // pointer events and the drop would silently do nothing. Blocking
        // the native drag keeps the pointer stream on the sensor.
        onDragStart={(event) => {
          event.preventDefault();
        }}
        {...draggable.attributes}
        {...draggable.listeners}
      >
        {hasChildren ? (
          <button
            type="button"
            className={`tree-twirl${expanded ? ' is-expanded' : ''}`}
            aria-expanded={expanded}
            aria-label={expanded ? t('tree:collapseNode') : t('tree:expandNode')}
            onClick={() => actions.toggle(id)}
          >
            <IconChevron />
          </button>
        ) : (
          <span className="tree-twirl tree-twirl--leaf" aria-hidden="true" />
        )}
        {renaming && node !== null ? (
          <RenameField
            initial={title}
            pending={actions.renamePending}
            error={actions.renameError}
            onCommit={actions.commitRename}
            onCancel={actions.cancelRename}
          />
        ) : isVaultRoot || (node !== null && node.kind === 'folder') ? (
          <button
            type="button"
            className="tree-link"
            role="treeitem"
            aria-level={depth}
            aria-expanded={expanded}
            aria-selected={isCurrent}
            tabIndex={labelTabIndex}
            onFocus={() => actions.setFocusId(id)}
            onClick={() => actions.toggle(id)}
            onDoubleClick={(event) => {
              event.preventDefault();
              if (canRename && node !== null) {
                actions.startRename(vaultId, node);
              }
            }}
          >
            {isVaultRoot ? <IconVault /> : <VaultNodeIcon kind="folder" />}
            <span className="tree-title">{title}</span>
            {!isVaultRoot && node !== null && node.protected && (
              <span className="tree-lock" role="img" aria-label={t('tree:lockBadge')}>
                <IconLock />
              </span>
            )}
          </button>
        ) : node !== null && node.kind === 'attachment' && !isImageAttachment(node) ? (
          <AttachmentRowLabel
            vaultId={vaultId}
            node={node}
            title={title}
            depth={depth}
            isCurrent={isCurrent}
            labelTabIndex={labelTabIndex}
            canRename={canRename}
          />
        ) : (
          node !== null && (
            <Link
              to={vaultFileHref(actions.tenantKey, vaultId, node.id)}
              className="tree-link"
              role="treeitem"
              aria-level={depth}
              aria-selected={isCurrent}
              aria-current={isCurrent ? 'page' : undefined}
              tabIndex={labelTabIndex}
              onFocus={() => actions.setFocusId(id)}
              onDoubleClick={(event) => {
                if (!canRename) {
                  return;
                }
                event.preventDefault();
                actions.startRename(vaultId, node);
              }}
            >
              <VaultNodeIcon kind={node.kind} />
              <span className="tree-title">{title}</span>
            </Link>
          )
        )}
        {showAdd && (
          <button
            type="button"
            className="tree-add"
            aria-label={t('tree:newIn', { type: title })}
            aria-haspopup="menu"
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              const parentId = isVaultRoot ? null : node.id;
              actions.openMenu({
                x: rect.left,
                y: rect.bottom + 2,
                label: t('tree:newIn', { type: title }),
                opener: event.currentTarget,
                entries: [
                  {
                    id: 'file',
                    label: t('tree:newFile'),
                    icon: <IconVaultFile />,
                    onSelect: () => {
                      actions.closeMenu();
                      actions.startCreate(vaultId, parentId, 'file');
                    },
                  },
                  {
                    id: 'folder',
                    label: t('tree:newFolder'),
                    icon: <IconVaultFolder />,
                    onSelect: () => {
                      actions.closeMenu();
                      actions.startCreate(vaultId, parentId, 'folder');
                    },
                  },
                ],
              });
            }}
          >
            <IconPlus />
          </button>
        )}
        {showMore && (
          <button
            type="button"
            className="tree-more"
            aria-label={t('tree:actionsFor', { title })}
            aria-haspopup="menu"
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              actions.openMenu({
                x: rect.left,
                y: rect.bottom + 2,
                label: t('tree:actionsFor', { title }),
                opener: event.currentTarget,
                entries: menuEntries(),
              });
            }}
          >
            <IconMore />
          </button>
        )}
      </div>
      {hasChildren && expanded && !isVaultRoot && (
        <ul className="tree-children" role="group">
          <VaultChildrenAt parentId={node.id} depth={depth + 1} />
        </ul>
      )}
    </li>
  );
}

/** Images open in the viewer page; every other attachment downloads (card
 * V7 point 6) — the same mime rule the viewer page applies. */
function isImageAttachment(node: VaultNodeRow): boolean {
  return node.kind === 'attachment' && node.mime !== null && node.mime.startsWith('image/');
}

/** Row label of a non-image attachment: a plain download anchor, so one
 * click fetches the file (no viewer page, no second click). The native
 * anchor would fire twice on the double click that opens the inline rename
 * (spec 10 §2), so with rename permission the click is held for a short
 * grace period and a double click cancels it and renames instead. */
function AttachmentRowLabel({
  vaultId,
  node,
  title,
  depth,
  isCurrent,
  labelTabIndex,
  canRename,
}: {
  vaultId: string;
  node: VaultNodeRow;
  title: string;
  depth: number;
  isCurrent: boolean;
  labelTabIndex: number;
  canRename: boolean;
}): ReactElement {
  const actions = useVaultActions();
  const downloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const href = vaultAttachmentUrl(vaultId, node.id);
  useEffect(
    () => () => {
      if (downloadTimer.current !== null) {
        clearTimeout(downloadTimer.current);
      }
    },
    [],
  );
  const startDownload = (): void => {
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.download = node.name;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  };
  return (
    <a
      href={href}
      download={node.name}
      className="tree-link"
      role="treeitem"
      aria-level={depth}
      aria-selected={isCurrent}
      tabIndex={labelTabIndex}
      onFocus={() => actions.setFocusId(node.id)}
      onClick={
        canRename
          ? (event) => {
              event.preventDefault();
              if (downloadTimer.current !== null) {
                clearTimeout(downloadTimer.current);
              }
              downloadTimer.current = setTimeout(() => {
                downloadTimer.current = null;
                startDownload();
              }, 220);
            }
          : undefined
      }
      onDoubleClick={
        canRename
          ? (event) => {
              event.preventDefault();
              if (downloadTimer.current !== null) {
                clearTimeout(downloadTimer.current);
                downloadTimer.current = null;
              }
              actions.startRename(vaultId, node);
            }
          : undefined
      }
    >
      <VaultNodeIcon kind={node.kind} />
      <span className="tree-title">{title}</span>
    </a>
  );
}

/** The small delete confirmation of spec 10 §2 for vault rows, styled with
 * the spaces popover classes. */
function DeleteVaultPopover({
  state,
  pending,
  onCancel,
  onConfirm,
}: {
  state: DeleteState;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (ref.current !== null && !ref.current.contains(event.target as Node)) {
        onCancel();
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onCancel();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onCancel]);
  return createPortal(
    <div
      ref={ref}
      className="confirm-popover"
      role="dialog"
      aria-label={t('tree:deleteTitle', { title: state.title })}
      style={{ left: Math.max(8, state.x), top: state.y }}
    >
      <p className="confirm-popover__title">{t('tree:deleteTitle', { title: state.title })}</p>
      <p>{t('tree:deleteVaultBody')}</p>
      <div className="confirm-popover__actions">
        <button type="button" className="btn" onClick={onCancel} disabled={pending}>
          {t('common:cancel')}
        </button>
        <button
          type="button"
          className="btn btn--danger confirm-popover__delete"
          onClick={onConfirm}
          disabled={pending}
        >
          {t('common:delete')}
        </button>
      </div>
    </div>,
    document.body,
  );
}
