import { useMutation, useQuery } from '@tanstack/react-query';
import { createPortal } from 'react-dom';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useNavigate, useParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import { ApiError, api } from '../api/client';
import {
  nodeKey,
  spacesKey,
  rootChildren,
  treeUrl,
  useInvalidateContent,
  useNodeMove,
  type MoveVariables,
} from '../api/queries';
import type {
  BookWithRole,
  Chapter,
  NodeType,
  ObjectRole,
  Space,
  SpaceWithRole,
  Page,
  PageWithContent,
  ProjectWithRole,
  TreeResponse,
  TreeNode,
} from '../api/types';
import type { QueryClient } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { nodeHref, pageHref } from '../routes';
import { useAuthMe } from '../auth';
import { FormDialog } from './Dialog';
import { ContextMenu, type MenuEntry } from './context-menu';
import { TypeIcon } from './icons';
import { useToast } from './toast';
import { planDrop, type DropRow } from './tree-drop';
import type { NodeRef } from '../../shared/hierarchy/moveRules';

/**
 * Node actions (card 18b, spec 10 §2/§4): the context menu, inline rename,
 * the move dialog and the delete confirm popover shared by the navigation
 * tree and the overview tiles. A single provider owns the menu, the inline
 * create draft and the mutations; rows and tiles only describe their node
 * via `NodeCtx` and hand it to `openMenu`. Create dialogs are gone (card
 * L5) — the "New" submenu starts the inline draft row (spec 10 §2).
 */

/** Exactly one placement, mirroring `pages.create` (docs/spec/02). */
export type PagePlacement = { bookId: string } | { chapterId: string } | { parentPageId: string };

/** The child kind an inline create draft or the "New" submenu produces. */
export type CreateRequest =
  | { kind: 'space' }
  | { kind: 'project'; spaceId: string; spaceKey: string }
  | { kind: 'book'; projectId: string }
  | { kind: 'chapter'; bookId: string }
  | { kind: 'page'; placement: PagePlacement };

/** Translated failure text of a failed mutation: the server already
 * translated its envelope (card 09); a rejected fetch (network failure)
 * gets its own text, anything else falls back to the generic message. */
export function useMutationError() {
  const { t } = useTranslation();
  return (err: unknown): string =>
    err instanceof ApiError
      ? err.message
      : err instanceof TypeError
        ? t('errors:network')
        : t('errors:internal');
}

/** Everything the provider needs to know about one node to act on it. */
export interface NodeCtx {
  node: TreeNode;
  /** Containing node; null for the tenant root, `undefined` when unknown. */
  parent: NodeRef | null;
  /** Parent of `parent` when the renderer knows it (outdent evidence). */
  grandparent?: NodeRef | null;
  ancestorIds: readonly string[];
  siblings: readonly TreeNode[];
  /** Role of the acting user on this node (unknown until a probe lands). */
  role: ObjectRole | undefined;
  tenantAdmin: boolean;
  /** Child creates this node offers, already filtered by role. */
  create: CreateRequest[];
  /** True when this node is the page currently shown in the content area. */
  isCurrent: boolean;
  /** Surface rendering this context. The inline rename editor opens only on
   * the surface that started it — the same node can be a tree row and a
   * tile at once, and two autofocus editors would cancel each other. */
  host: 'row' | 'tile' | 'label';
  spaceKey?: string;
  projectKey?: string;
  /** Card V10: when present, the menu gains "Copy or move to …" (wiki page
   * rows with a vault area) — the row renderer owns the picker it opens. */
  transfer?: (opener: HTMLElement | null) => void;
}

/** Where the inline create editor (spec 10 §2) is open. `parentId` is the
 * node id of the row whose children list holds the draft row — null is the
 * tenant root list (space drafts). `seq` keys the editor instance so
 * starting a new draft remounts the input instead of keeping the previous
 * draft's text. */
export interface CreateDraft {
  seq: number;
  request: CreateRequest;
  parentId: string | null;
}

export interface NodeActionsApi {
  openMenu: (x: number, y: number, ctx: NodeCtx, opener: HTMLElement | null) => void;
  /** `"<host>:<nodeKey>"` of the node whose rename editor is open. */
  renameId: string | null;
  renamePending: boolean;
  startRename: (ctx: NodeCtx) => void;
  commitRename: (ctx: NodeCtx, title: string) => void;
  cancelRename: () => void;
  /** Inline create (spec 10 §2): the active draft row, null when none. */
  createDraft: CreateDraft | null;
  createPending: boolean;
  /** Server message shown under the draft input; the input stays editable. */
  createError: string | null;
  startCreate: (request: CreateRequest, parentId: string | null) => void;
  commitCreate: (title: string) => void;
  cancelCreate: () => void;
  runMove: (vars: MoveVariables) => void;
}

const NodeActionsContext = createContext<NodeActionsApi | null>(null);

export function useNodeActions(): NodeActionsApi {
  const apiValue = useContext(NodeActionsContext);
  if (apiValue === null) {
    throw new Error('useNodeActions must be used below NodeActionsProvider');
  }
  return apiValue;
}

/** `manage` covers space/project/book, `edit` chapter/page (card 14b). */
export function canManageType(type: TreeNode['type']): boolean {
  return type !== 'chapter' && type !== 'page';
}

/** Structural scope of the overview a tile belongs to (card 18b). */
export interface TileScope {
  /** Containing node of the listed children. */
  parent: NodeRef | null;
  /** Book id when the overview sits inside one (book page tiles). */
  bookId?: string;
  spaceKey?: string;
  projectKey?: string;
}

/** Cache probes against the shared react-query cache — the same sources the
 * tree rows' role probes read (a role stays unknown until a `get`-shaped
 * response for the node landed there). */
function cacheProbes(queryClient: QueryClient) {
  return {
    spaceKeyFor: (spaceId: string) =>
      queryClient.getQueryData<Space[]>(spacesKey)?.find((row) => row.id === spaceId)?.key ??
      spaceId,
    spaceRole: (spaceId: string) =>
      queryClient.getQueryData<SpaceWithRole>(['space', spaceId])?.role,
    projectRole: (projectId: string) =>
      queryClient.getQueryData<ProjectWithRole>(['project', projectId])?.role,
    bookRole: (bookId: string | undefined) =>
      bookId === undefined
        ? undefined
        : queryClient.getQueryData<BookWithRole>(['book', bookId])?.role,
    bookIdFor: (row: Pick<TreeNode, 'type' | 'id'>) =>
      row.type === 'chapter'
        ? queryClient.getQueryData<Chapter>(['chapter', row.id])?.bookId
        : row.type === 'page'
          ? queryClient.getQueryData<PageWithContent>(['page', row.id])?.bookId
          : undefined,
  };
}

/**
 * Menu context for one overview tile. Roles come from the caches the pages
 * already fill; an unknown role hides the tile's menu exactly like the tree
 * row's "+" button stays hidden (card 17 convention). Siblings stay empty —
 * tiles give no sibling evidence, so the move dialog plans against the
 * target's position ("at end") instead of a sibling anchor.
 */
export function tileCtx(
  queryClient: QueryClient,
  item: { kind: NodeType; id: string; title: string },
  scope: TileScope,
  tenantAdmin: boolean,
): NodeCtx {
  const probes = cacheProbes(queryClient);
  const node: TreeNode = {
    type: item.kind,
    id: item.id,
    title: item.title,
    position: 0,
    hasChildren: true,
  };
  const bookId =
    item.kind === 'book'
      ? item.id
      : (scope.bookId ??
        (item.kind === 'chapter' || item.kind === 'page'
          ? probes.bookIdFor({ type: item.kind, id: item.id })
          : undefined));
  const role =
    item.kind === 'space'
      ? probes.spaceRole(item.id)
      : item.kind === 'project'
        ? probes.projectRole(item.id)
        : probes.bookRole(bookId);
  return {
    node,
    parent: scope.parent,
    ancestorIds: [],
    siblings: [],
    role,
    tenantAdmin,
    create: childCreateRequests(node, probes),
    isCurrent: false,
    host: 'tile',
    spaceKey: scope.spaceKey,
    projectKey: scope.projectKey,
  };
}

/** True when `ctx` yields at least one menu entry — triggers stay hidden
 * otherwise (no dead "…" buttons). */
export function menuAvailable(ctx: NodeCtx): boolean {
  return ctx.create.length > 0 || canRenameNode(ctx);
}

/** Rename gate (spec 10 §2): `manage` on space/project/book, `edit`
 * on chapter/page. The context-menu entry, double-click and F2 share it. */
export function canRenameNode(ctx: NodeCtx): boolean {
  return (
    ctx.role !== undefined &&
    (canManageType(ctx.node.type)
      ? ctx.role === 'admin'
      : ctx.role === 'editor' || ctx.role === 'admin')
  );
}

/** Label of a create request — doubles as the inline create prefill, the
 * i18n default name of the new node (spec 10 §2). */
export function createRequestLabel(t: TFunction, request: CreateRequest): string {
  switch (request.kind) {
    case 'space':
      return t('tree:newSpace');
    case 'project':
      return t('tree:newProject');
    case 'book':
      return t('tree:newBook');
    case 'chapter':
      return t('tree:newChapter');
    case 'page':
      return 'parentPageId' in request.placement ? t('tree:newSubpage') : t('tree:newPage');
  }
}

/** Create requests the node offers, mirroring the row "+" button rules. */
export function childCreateRequests(
  node: Pick<TreeNode, 'type' | 'id'>,
  probes: {
    spaceKeyFor: (id: string) => string;
    spaceRole: (id: string) => ObjectRole | undefined;
    projectRole: (id: string) => ObjectRole | undefined;
    bookRole: (id: string | undefined) => ObjectRole | undefined;
    bookIdFor: (node: Pick<TreeNode, 'type' | 'id'>) => string | undefined;
  },
): CreateRequest[] {
  const edit = (role: ObjectRole | undefined) => role === 'editor' || role === 'admin';
  switch (node.type) {
    case 'space':
      return probes.spaceRole(node.id) === 'admin'
        ? [{ kind: 'project', spaceId: node.id, spaceKey: probes.spaceKeyFor(node.id) }]
        : [];
    case 'project':
      return probes.projectRole(node.id) === 'admin' ? [{ kind: 'book', projectId: node.id }] : [];
    case 'book':
      return edit(probes.bookRole(node.id))
        ? [
            { kind: 'chapter', bookId: node.id },
            { kind: 'page', placement: { bookId: node.id } },
          ]
        : [];
    case 'chapter':
      return edit(probes.bookRole(probes.bookIdFor(node)))
        ? [{ kind: 'page', placement: { chapterId: node.id } }]
        : [];
    case 'page':
      return edit(probes.bookRole(probes.bookIdFor(node)))
        ? [{ kind: 'page', placement: { parentPageId: node.id } }]
        : [];
  }
}

/** Inline rename editor replacing the row label (card 18b, point 1).
 * Spec 10 §2: Enter **and blur** save, only Esc cancels. */
export function RenameField({
  initial,
  pending,
  error = null,
  onCommit,
  onCancel,
}: {
  initial: string;
  pending: boolean;
  /** A refused name shows its reason at the field (card V7, spec 10 §2). */
  error?: string | null;
  onCommit: (title: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  // One request per title: committing flips `pending`, and the resulting
  // disable blurs the input — that blur must not resend what Enter sent.
  const sent = useRef<string | null>(null);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  const commit = () => {
    const title = value.trim();
    if (title === '' || title === sent.current) {
      return;
    }
    sent.current = title;
    onCommit(title);
  };

  return (
    <>
      <input
        ref={ref}
        type="text"
        className="rename-input"
        value={value}
        disabled={pending}
        aria-label={t('common:rename')}
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => {
          // An empty field on blur abandons the edit; text on blur saves.
          if (value.trim() === '') {
            onCancel();
          } else {
            commit();
          }
        }}
        onKeyDown={(event) => {
          // Keep the editor out of the tree navigation and the Alt+arrow moves.
          event.stopPropagation();
          if (event.key === 'Enter') {
            event.preventDefault();
            commit();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
          }
        }}
      />
      {error !== null && <p className="tree-create-error">{error}</p>}
    </>
  );
}

/** Inline create editor of the draft row (spec 10 §2). Enter/blur create,
 * Esc discards without any request; a server error stays visible under the
 * field while the input keeps its content for a retry. */
export function CreateField({
  initial,
  pending,
  error,
  onCommit,
  onCancel,
}: {
  initial: string;
  pending: boolean;
  error: string | null;
  onCommit: (title: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  // Same double-commit guard as RenameField (pending-disable blurs).
  const sent = useRef<string | null>(null);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  const commit = () => {
    const title = value.trim();
    if (title === '' || title === sent.current || pending) {
      return;
    }
    sent.current = title;
    onCommit(title);
  };

  return (
    <>
      <input
        ref={ref}
        type="text"
        className="rename-input"
        value={value}
        aria-label={initial}
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => {
          // Clearing the field and blurring discards (like Esc); text on
          // blur creates (spec 10 §2).
          if (value.trim() === '') {
            onCancel();
          } else {
            commit();
          }
        }}
        onKeyDown={(event) => {
          // Keep the editor out of the tree navigation and the Alt+arrow moves.
          event.stopPropagation();
          if (event.key === 'Enter') {
            event.preventDefault();
            commit();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
          }
        }}
      />
      {error !== null && (
        <p className="tree-create-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function countDescendants(nodes: readonly TreeNode[]): number {
  let total = 0;
  for (const node of nodes) {
    total += 1 + countDescendants(node.children ?? []);
  }
  return total;
}

/** Where the delete confirm popover sits: the node plus the anchor point
 * (left/bottom of the row or tile that opened the menu, spec 10 §2). */
interface DeleteState {
  ctx: NodeCtx;
  x: number;
  y: number;
}

/** Delete confirm popover (spec 10 §2): one small popover anchored to the
 * row, stating how many nested items go with the node. No modal form —
 * outside clicks and Escape dismiss it without any request. */
function DeleteConfirm({
  state,
  onClose,
  onDeleted,
}: {
  state: DeleteState;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const ctx = state.ctx;
  const rootRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const subtree = useQuery({
    queryKey: ['tree', ctx.node.type, ctx.node.id, 'subtree'],
    queryFn: () => api<TreeResponse>(treeUrl(ctx.node.type, ctx.node.id, 10)),
  });
  const mutation = useMutation({
    mutationFn: () =>
      api<unknown>(`/api/nodes/${ctx.node.type}/${ctx.node.id}`, { method: 'DELETE' }),
    onSuccess: onDeleted,
  });
  const count =
    subtree.data === undefined
      ? null
      : countDescendants(rootChildren(subtree.data, ctx.node.type) ?? []);
  const error = mutation.error !== null ? mutation.error.message : null;
  const title = t('tree:deleteTitle', { title: ctx.node.title });

  // Focus lands on Cancel — the destructive button stays deliberate.
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  // Keep the popover inside the viewport (no-op in jsdom, where boxes are 0).
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (el !== null && el.offsetWidth > 0) {
      const left = Math.max(8, Math.min(state.x, window.innerWidth - el.offsetWidth - 8));
      const top = Math.max(8, Math.min(state.y, window.innerHeight - el.offsetHeight - 8));
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    }
  }, [state.x, state.y]);

  // Any pointer press outside dismisses without a request.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [onClose]);

  return (
    <div
      ref={rootRef}
      className="confirm-popover"
      role="dialog"
      aria-label={title}
      style={{ left: `${state.x}px`, top: `${state.y}px` }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <p className="confirm-popover__title">{title}</p>
      <p>
        {count === null
          ? t('tree:loading')
          : count === 0
            ? t('tree:deleteNoDescendants')
            : count === 1
              ? t('tree:deleteWithOne')
              : t('tree:deleteWithMany', { count })}
      </p>
      {error !== null && (
        <p className="confirm-popover__error" role="alert">
          {error}
        </p>
      )}
      <div className="confirm-popover__actions">
        <button ref={cancelRef} type="button" className="btn" onClick={onClose}>
          {t('common:cancel')}
        </button>
        <button
          type="button"
          className="btn btn--danger confirm-popover__delete"
          disabled={count === null || mutation.isPending}
          onClick={() => mutation.mutate()}
        >
          {t('common:delete')}
        </button>
      </div>
    </div>
  );
}

interface PickerRow {
  row: DropRow;
  depth: number;
}

interface MoveSelection {
  key: string;
  title: string;
  options: { zone: 'inside' | 'before' | 'after'; plan: MoveVariables }[];
  index: number;
}

/** Move dialog: a full-tree picker where only move-rule-valid targets —
 * and only their valid zones — can be selected (card 18b, point 1). */
function MoveDialog({
  ctx,
  onClose,
  onMove,
}: {
  ctx: NodeCtx;
  onClose: () => void;
  onMove: (vars: MoveVariables) => void;
}) {
  const { t } = useTranslation();
  const tree = useQuery({
    queryKey: ['tree', 'move-picker'],
    queryFn: () => api<TreeResponse>(treeUrl('tenant', undefined, 10)),
  });
  const [selection, setSelection] = useState<MoveSelection | null>(null);

  const rows: PickerRow[] = [];
  const walk = (
    nodes: readonly TreeNode[],
    parent: NodeRef | null,
    ancestors: readonly string[],
    depth: number,
  ) => {
    for (const node of nodes) {
      rows.push({
        row: { node, parent, ancestorIds: ancestors, siblings: nodes },
        depth,
      });
      if (node.children !== undefined) {
        walk(node.children, { type: node.type, id: node.id }, [...ancestors, node.id], depth + 1);
      }
    }
  };
  if (tree.data !== undefined) {
    walk(rootChildren(tree.data, 'tenant') ?? [], null, [], 1);
  }

  const sourceRow: DropRow = {
    node: ctx.node,
    parent: ctx.parent,
    ancestorIds: ctx.ancestorIds,
    siblings: ctx.siblings,
  };

  const zonesFor = (row: DropRow) => {
    const options: { zone: 'inside' | 'before' | 'after'; plan: MoveVariables }[] = [];
    for (const zone of ['inside', 'before', 'after'] as const) {
      const plan = planDrop(sourceRow, row, zone);
      if (plan !== null) {
        options.push({ zone, plan });
      }
    }
    return options;
  };

  const zoneLabel = (zone: 'inside' | 'before' | 'after', title: string) =>
    zone === 'inside'
      ? t('tree:positionEnd', { title })
      : zone === 'before'
        ? t('tree:positionBefore', { title })
        : t('tree:positionAfter', { title });

  const submit = () => {
    if (selection === null) {
      return;
    }
    const option = selection.options[selection.index];
    if (option !== undefined) {
      onMove(option.plan);
    }
    onClose();
  };

  return (
    <FormDialog
      title={t('tree:moveTitle', { title: ctx.node.title })}
      submitLabel={t('common:move')}
      canSubmit={selection !== null}
      pending={false}
      error={tree.error !== null ? tree.error.message : null}
      onClose={onClose}
      onSubmit={submit}
    >
      <p id="move-target-help">{t('tree:moveTarget')}</p>
      {tree.isPending ? (
        <p>{t('tree:loading')}</p>
      ) : (
        <ul className="move-picker" role="tree" aria-labelledby="move-target-help">
          {rows.map(({ row, depth }) => {
            const key = nodeKey(row.node);
            const options = zonesFor(row);
            const selectable = options.length > 0;
            const selected = selection !== null && selection.key === key;
            return (
              <li role="none" key={key}>
                <div
                  role="treeitem"
                  tabIndex={selectable ? 0 : -1}
                  aria-level={depth}
                  aria-selected={selected}
                  aria-disabled={!selectable}
                  data-move-option={key}
                  className={`move-picker__row${selected ? ' is-selected' : ''}${
                    selectable ? '' : ' is-disabled'
                  }`}
                  style={{ paddingLeft: `${(depth - 1) * 14}px` }}
                  onClick={() => {
                    if (selectable) {
                      setSelection({ key, title: row.node.title, options, index: 0 });
                    }
                  }}
                  onKeyDown={(event) => {
                    if ((event.key === 'Enter' || event.key === ' ') && selectable) {
                      event.preventDefault();
                      setSelection({ key, title: row.node.title, options, index: 0 });
                    }
                  }}
                >
                  <TypeIcon type={row.node.type} />
                  <span className="move-picker__title">{row.node.title}</span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {selection !== null && (
        <fieldset className="move-picker__zones">
          <legend>{t('tree:position')}</legend>
          {selection.options.map((option, index) => (
            <label key={option.zone} className="move-picker__zone">
              <input
                type="radio"
                name="move-zone"
                checked={index === selection.index}
                onChange={() => setSelection({ ...selection, index })}
              />
              {zoneLabel(option.zone, selection.title)}
            </label>
          ))}
        </fieldset>
      )}
    </FormDialog>
  );
}

interface OpenMenuState {
  entries: MenuEntry[];
  x: number;
  y: number;
  label: string;
  opener: HTMLElement | null;
}

export function NodeActionsProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { tenantKey } = useParams<{ tenantKey: string }>();
  const toast = useToast();
  const me = useAuthMe();
  const invalidate = useInvalidateContent();
  const move = useNodeMove();

  const [menu, setMenu] = useState<OpenMenuState | null>(null);
  const [renameId, setRenameId] = useState<string | null>(null);
  const [moveCtx, setMoveCtx] = useState<NodeCtx | null>(null);
  const [deleteState, setDeleteState] = useState<DeleteState | null>(null);

  const closeMenu = useCallback(() => setMenu(null), []);

  const startRename = useCallback(
    (ctx: NodeCtx) => {
      closeMenu();
      setRenameId(`${ctx.host}:${nodeKey(ctx.node)}`);
    },
    [closeMenu],
  );

  const cancelRename = useCallback(() => setRenameId(null), []);

  const renameMutation = useMutation<
    void,
    Error,
    { type: TreeNode['type']; id: string; title: string }
  >({
    mutationFn: async (vars) => {
      await api<Record<string, unknown>>(`/api/nodes/${vars.type}/${vars.id}/title`, {
        method: 'PATCH',
        body: { title: vars.title },
      });
    },
    onSuccess: () => {
      setRenameId(null);
      invalidate();
    },
    onError: (error) => {
      toast({
        text:
          error instanceof ApiError && error.message !== ''
            ? error.message
            : t('tree:renameFailed'),
      });
    },
  });

  const commitRename = (ctx: NodeCtx, title: string) => {
    if (title === ctx.node.title) {
      // Blur over an unchanged title closes the editor without a request.
      setRenameId(null);
      return;
    }
    renameMutation.mutate({ type: ctx.node.type, id: ctx.node.id, title });
  };

  // Inline create (spec 10 §2): one draft row at a time; starting a new one
  // silently discards the old (nothing was sent for it). Only name/title is
  // typed — keys are server-generated (card L3), descriptions stay out of
  // the creation flow entirely (spec 10 §2).
  const [createDraft, setCreateDraft] = useState<CreateDraft | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const draftSeq = useRef(0);
  const errorMessage = useMutationError();

  const startCreate = useCallback(
    (request: CreateRequest, parentId: string | null) => {
      closeMenu();
      setCreateError(null);
      draftSeq.current += 1;
      setCreateDraft({ seq: draftSeq.current, request, parentId });
    },
    [closeMenu],
  );

  const cancelCreate = useCallback(() => {
    setCreateDraft(null);
    setCreateError(null);
  }, []);

  const createMutation = useMutation<unknown, Error, { request: CreateRequest; title: string }>({
    mutationFn: ({ request, title }) => {
      switch (request.kind) {
        case 'space':
          return api<Space>('/api/spaces', { method: 'POST', body: { name: title } });
        case 'project':
          return api(`/api/spaces/${request.spaceId}/projects`, {
            method: 'POST',
            body: { name: title },
          });
        case 'book':
          return api(`/api/projects/${request.projectId}/books`, {
            method: 'POST',
            body: { name: title },
          });
        case 'chapter':
          return api(`/api/books/${request.bookId}/chapters`, { method: 'POST', body: { title } });
        case 'page':
          return api('/api/pages', { method: 'POST', body: { ...request.placement, title } });
      }
    },
    onSuccess: (result, vars) => {
      setCreateDraft(null);
      setCreateError(null);
      invalidate();
      if (vars.request.kind === 'page' && tenantKey !== undefined) {
        // Spec 10 §2: a new page opens in the editor on the right; the other
        // kinds keep the tree focus (their overview is not an editor).
        const page = result as Page;
        navigate(pageHref(tenantKey, page.id, page.slug));
      }
    },
    onError: (error) => {
      setCreateError(errorMessage(error));
    },
  });

  const commitCreate = (title: string) => {
    if (createDraft === null || createMutation.isPending) {
      return;
    }
    setCreateError(null);
    createMutation.mutate({ request: createDraft.request, title });
  };

  const runMove = (vars: MoveVariables) => {
    move.mutate(vars, {
      onSuccess: (_result, variables) => {
        const undo = variables.undo;
        toast({
          text: t('tree:moved'),
          ...(undo !== undefined
            ? { action: { label: t('common:undo'), onClick: () => move.mutate(undo) } }
            : {}),
        });
      },
      onError: (error) => {
        toast({
          text:
            error instanceof ApiError && error.message !== ''
              ? error.message
              : t('tree:moveFailed'),
        });
      },
    });
  };

  const openMenu = useCallback(
    (x: number, y: number, ctx: NodeCtx, opener: HTMLElement | null) => {
      const entries: MenuEntry[] = [];
      if (ctx.create.length > 0) {
        entries.push({
          id: 'new',
          label: t('common:new'),
          children: ctx.create.map((request, index) => ({
            id: `create-${index}`,
            label: createRequestLabel(t, request),
            // Spec 10 §2/§7: no create dialog — the menu starts the same
            // inline draft row the hover "+" uses, under this node.
            onSelect: () => startCreate(request, ctx.node.id),
          })),
        });
      }
      // Card V10 task 6: "Copy or move to …" — also for readers (a copy only
      // needs read on the source), hence before the rename gate.
      if (ctx.transfer !== undefined) {
        entries.push({
          id: 'transfer',
          label: t('tree:transferTo'),
          onSelect: () => {
            closeMenu();
            ctx.transfer?.(opener);
          },
        });
      }
      if (canRenameNode(ctx)) {
        entries.push({
          id: 'rename',
          label: t('common:rename'),
          onSelect: () => startRename(ctx),
        });
        if (ctx.node.type !== 'space') {
          entries.push({
            id: 'move',
            label: t('common:move'),
            onSelect: () => {
              closeMenu();
              setMoveCtx(ctx);
            },
          });
        }
        const deletable = ctx.node.type !== 'space' || ctx.tenantAdmin;
        if (deletable) {
          entries.push({
            id: 'delete',
            label: t('common:delete'),
            danger: true,
            onSelect: () => {
              // The confirm popover anchors to the bottom-left of the row
              // that opened the menu (spec 10 §2); the opener is still
              // mounted at selection time, so its box is measurable.
              const rect = opener?.getBoundingClientRect();
              closeMenu();
              setDeleteState({ ctx, x: rect?.left ?? x, y: rect?.bottom ?? y });
            },
          });
        }
      }
      if (entries.length === 0) {
        return;
      }
      setMenu({ entries, x, y, label: t('tree:actionsFor', { title: ctx.node.title }), opener });
    },
    [closeMenu, startCreate, startRename, t],
  );

  const onDeleted = useCallback(() => {
    const ctx = deleteState?.ctx ?? null;
    setDeleteState(null);
    invalidate();
    // The trash card will add restore; for now the toast carries no undo.
    toast({ text: t('tree:deleted') });
    if (ctx !== null && ctx.isCurrent) {
      const path =
        ctx.parent === null || tenantKey === undefined
          ? `/t/${tenantKey ?? ''}`
          : nodeHref(tenantKey, ctx.parent, { spaceKey: ctx.spaceKey, projectKey: ctx.projectKey });
      navigate(path);
    }
  }, [deleteState, invalidate, navigate, t, tenantKey, toast]);

  const apiValue: NodeActionsApi = {
    openMenu,
    renameId,
    renamePending: renameMutation.isPending,
    startRename,
    commitRename,
    cancelRename,
    createDraft,
    createPending: createMutation.isPending,
    createError,
    startCreate,
    commitCreate,
    cancelCreate,
    runMove,
  };

  return (
    <NodeActionsContext.Provider value={apiValue}>
      {children}
      {menu !== null &&
        // Portal to the document body: the sidebar uses transforms on
        // narrow screens, which would capture fixed positioning.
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
      {moveCtx !== null && (
        <MoveDialog
          ctx={moveCtx}
          onClose={() => setMoveCtx(null)}
          onMove={(vars) => runMove(vars)}
        />
      )}
      {deleteState !== null &&
        createPortal(
          <DeleteConfirm
            state={deleteState}
            onClose={() => setDeleteState(null)}
            onDeleted={onDeleted}
          />,
          document.body,
        )}
    </NodeActionsContext.Provider>
  );
}
