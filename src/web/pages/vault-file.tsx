/**
 * The vault document page (card V8, route `/t/<tenant>/v/<vault id>/<node
 * id>`): a Markdown file opens as an editable wiki page following the
 * VaultDoc screen (without the properties row and Versions button, which
 * arrive with V8b). The page bar carries the path, the autosave state,
 * the last change with author and "View Markdown"; the editor itself
 * lives in `vault-doc/VaultDocEditor`. Attachments keep the V7 viewer.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../api/client';
import {
  canWriteVault,
  isVaultAdmin,
  createVaultFile,
  fetchVaultFile,
  uploadVaultAttachment,
  useVaultBacklinks,
  useVaultFile,
  useVaultVersions,
  useVaults,
  useVaultsEnabled,
  useVaultTree,
  vaultBacklinksQueryKey,
  vaultDisplayName,
  vaultFileQueryKey,
  vaultTreeQueryKey,
  vaultVersionsQueryKey,
  writeVaultFile,
} from '../api/vaults';
import type { VaultFileResponse, VaultNodeRow } from '../api/vaults';
import { vaultAttachmentUrl, vaultFileHref } from '../routes';
import { PageBar } from '../components/page-bar';
import { FormDialog } from '../components/Dialog';
import { lastChangeLabel } from '../components/OverviewList';
import { IconVaultFile } from '../components/icons';
import { useToast } from '../components/toast';
import {
  changedVaultBlocks,
  parseVaultMarkdown,
  resolveVaultConflict,
  serializeVaultMarkdown,
  mergeVaultText,
} from '../../shared/vault-markdown';
import { subscribeVaultLive } from '../vault-doc/live';
import { restoreVaultNode } from '../api/vaults';
import { VaultDocEditor, vaultTitleBlock } from '../vault-doc/VaultDocEditor';
import type {
  VaultDocEditorApi,
  VaultDocStatus,
  VaultSaveResult,
} from '../vault-doc/VaultDocEditor';
import { PropertyRow } from '../vault-doc/PropertyRow';
import type { FrontmatterDraft } from '../vault-doc/PropertyRow';
import { VaultVersionsPanel } from '../vault-doc/VaultVersionsPanel';
import { plainTitle, resolveWikiTarget } from '../vault-doc/mapping';
import type { VaultWikiContext } from '../vault-doc/nodes';

export function VaultFilePage(): ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pushToast = useToast();
  const { tenantKey, vaultId, nodeId } = useParams<{
    tenantKey: string;
    vaultId: string;
    nodeId: string;
  }>();

  const tree = useVaultTree(vaultId, true);
  const fileQuery = useVaultFile(vaultId, nodeId);
  const enabledQuery = useVaultsEnabled();
  const vaultList = useVaults(enabledQuery.data?.settings.vaultsEnabled === true);

  const nodes: VaultNodeRow[] = useMemo(() => tree.data?.nodes ?? [], [tree.data]);
  const node = nodes.find((candidate) => candidate.id === nodeId);

  // Attachments keep the card V7 viewer; only .md files open as documents.
  const isAttachment = node?.kind === 'attachment';
  const isFolder = node?.kind === 'folder';

  // --- roles (spec 13 §6): reader everywhere and protected folders for
  // non-admins render read-only without any toolbar.
  const role = vaultList.data?.vaults.find((vault) => vault.id === vaultId)?.role ?? 'reader';
  const protectedNode = useMemo(() => {
    const byId = new Map(nodes.map((row) => [row.id, row]));
    let cursor = node?.parentId ?? null;
    while (cursor !== null) {
      const parent = byId.get(cursor);
      if (parent === undefined) {
        break;
      }
      if (parent.protected) {
        return true;
      }
      cursor = parent.parentId;
    }
    return node?.protected === true;
  }, [nodes, node]);
  const editable =
    !isAttachment && !isFolder && canWriteVault(role) && (!protectedNode || isVaultAdmin(role));

  // --- base revision -------------------------------------------------------
  // `base` is the text the editor is re-baselined against: server data
  // first, then our own saves (immediately) and silent external changes
  // while clean. V9 refines the external-change UX (spec 13 §5).
  const [base, setBase] = useState<VaultFileResponse | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [status, setStatus] = useState<VaultDocStatus>('saved');
  const [conflictBy, setConflictBy] = useState<string | null>(null);
  const [viewSource, setViewSource] = useState(false);
  const draftRef = useRef<string | null>(null);
  const statusDirtyRef = useRef(false);
  const ownSaveRef = useRef(false);
  const baseRef = useRef<VaultFileResponse | null>(null);
  baseRef.current = base;

  // --- V9 live: SSE events land without a page reload --------------------
  /** set right before the base changes through liveAdopt: the base effect
   * must not rebuild (remount) the editor for a change it adopted itself */
  const liveAdoptRef = useRef(false);
  // onSave runs while the callbacks below may not exist yet (render order),
  // so the merge is reached through a ref
  const liveMergeRef = useRef<
    ((current: VaultFileResponse, own: string) => Promise<boolean>) | null
  >(null);
  const fileQueryRef = useRef(fileQuery);
  fileQueryRef.current = fileQuery;
  const [liveNote, setLiveNote] = useState<{ author: string; count: number } | null>(null);
  const [deletedBy, setDeletedBy] = useState<string | null>(null);

  // --- V8b: properties row, versions panel, backlinks, broken links -------
  const editorApiRef = useRef<VaultDocEditorApi | null>(null);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [backlinksOpen, setBacklinksOpen] = useState(false);
  const [createTarget, setCreateTarget] = useState<string | null>(null);
  const [creatingFile, setCreatingFile] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const isMarkdown = !isAttachment && !isFolder;
  const versionsQuery = useVaultVersions(vaultId, isMarkdown ? nodeId : undefined);
  const backlinksQuery = useVaultBacklinks(vaultId, isMarkdown ? nodeId : undefined);
  const backlinks = backlinksQuery.data?.links ?? [];
  const versionCount = versionsQuery.data?.versions.length ?? 0;

  const onStatus = useCallback((next: VaultDocStatus) => {
    statusDirtyRef.current = next === 'dirty' || next === 'saving';
    setStatus(next);
  }, []);

  // A different file always starts from scratch.
  useEffect(() => {
    setBase(null);
    setConflictBy(null);
    setViewSource(false);
    setStatus('saved');
    statusDirtyRef.current = false;
    draftRef.current = null;
  }, [nodeId]);

  const fileData = fileQuery.data;
  useEffect(() => {
    if (fileData === undefined || fileData.id !== nodeId) {
      return;
    }
    setBase((prev) => {
      if (prev === null) {
        return fileData;
      }
      if (prev.contentHash === fileData.contentHash) {
        return prev;
      }
      if (statusDirtyRef.current) {
        return prev; // an own save is in flight — its result re-baselines
      }
      return fileData;
    });
  }, [fileData, nodeId]);

  // A base hash change the editor did not produce itself rebuilds the
  // document (reload button, external change while clean).
  const lastHashRef = useRef<string | null>(null);
  useEffect(() => {
    const hash = base?.contentHash ?? null;
    if (hash === null || hash === lastHashRef.current) {
      return;
    }
    const known = lastHashRef.current === null || ownSaveRef.current || liveAdoptRef.current;
    lastHashRef.current = hash;
    ownSaveRef.current = false;
    liveAdoptRef.current = false;
    if (!known) {
      setReloadToken((token) => token + 1);
    }
  }, [base?.contentHash]);

  const onSave = useCallback(
    async (text: string): Promise<VaultSaveResult> => {
      const current = baseRef.current;
      if (vaultId === undefined || current === null) {
        return 'error';
      }
      try {
        ownSaveRef.current = true;
        const result = await writeVaultFile(
          vaultId,
          current.parentId,
          current.name,
          text,
          current.contentHash,
        );
        setBase({
          ...current,
          content: text,
          contentHash: result.contentHash,
          version: result.version,
          updatedAt: result.updatedAt,
        });
        void queryClient.invalidateQueries({
          queryKey: vaultFileQueryKey(vaultId, current.id),
        });
        void queryClient.invalidateQueries({ queryKey: vaultTreeQueryKey(vaultId) });
        // link graph and version list move with every stored text (V8b)
        void queryClient.invalidateQueries({
          queryKey: vaultVersionsQueryKey(vaultId, current.id),
        });
        void queryClient.invalidateQueries({
          queryKey: vaultBacklinksQueryKey(vaultId, current.id),
        });
        return 'saved';
      } catch (error) {
        ownSaveRef.current = false;
        if (error instanceof ApiError && error.code === 'version_conflict') {
          const details = error.details as { changed_by?: string } | undefined;
          const by = details?.changed_by !== undefined ? details.changed_by : null;
          // V9: try the three-way merge per block before bothering the user
          if ((await liveMergeRef.current?.(current, text)) === true) {
            return 'saved';
          }
          setConflictBy(by);
          void queryClient.invalidateQueries({
            queryKey: vaultFileQueryKey(vaultId, current.id),
          });
          return 'conflict';
        }
        return 'error';
      }
    },
    [queryClient, vaultId],
  );

  const reload = useCallback(() => {
    setConflictBy(null);
    setStatus('saved');
    statusDirtyRef.current = false;
    draftRef.current = null;
    void fileQuery.refetch();
    // the refetched text differs from `base` -> the base effect bumps the
    // reload token and the editor rebuilds from the stored text
  }, [fileQuery]);

  const copyMyText = useCallback(() => {
    const text = draftRef.current ?? baseRef.current?.content ?? '';
    void navigator.clipboard.writeText(text);
    pushToast({ text: t('vaults:copiedText') });
  }, [pushToast, t]);

  const invalidateFileSiblings = useCallback(
    (fileId: string) => {
      if (vaultId === undefined) {
        return;
      }
      void queryClient.invalidateQueries({ queryKey: vaultTreeQueryKey(vaultId) });
      void queryClient.invalidateQueries({ queryKey: vaultVersionsQueryKey(vaultId, fileId) });
      void queryClient.invalidateQueries({ queryKey: vaultBacklinksQueryKey(vaultId, fileId) });
    },
    [queryClient, vaultId],
  );

  /** Store `text` and hand it back to the editor without a remount. */
  const storeAndAdopt = useCallback(
    async (current: VaultFileResponse, text: string, baseHash: string): Promise<boolean> => {
      if (vaultId === undefined) {
        return false;
      }
      try {
        const result = await writeVaultFile(
          vaultId,
          current.parentId,
          current.name,
          text,
          baseHash,
        );
        const flash = changedVaultBlocks(baseRef.current?.content ?? current.content, text);
        liveAdoptRef.current = true;
        ownSaveRef.current = true;
        editorApiRef.current?.liveAdopt(text, flash);
        setBase({
          ...current,
          content: text,
          contentHash: result.contentHash,
          version: result.version,
          updatedAt: result.updatedAt,
        });
        invalidateFileSiblings(current.id);
        return true;
      } catch {
        return false;
      }
    },
    [invalidateFileSiblings, vaultId],
  );

  /** Three-way merge per block (card V9): base = text the editor started
   * from, own = the draft, foreign = what the server stores now. Different
   * blocks merge and save silently; a shared block keeps the foreign text
   * and shows the own text above it as a marked region — also saved. */
  const liveMerge = useCallback(
    async (current: VaultFileResponse, own: string): Promise<boolean> => {
      if (vaultId === undefined) {
        return false;
      }
      const refetched = await fileQueryRef.current.refetch();
      const foreign = refetched.data;
      if (foreign === undefined || foreign.contentHash === current.contentHash) {
        return false; // the server did not actually move on
      }
      const merged = mergeVaultText(current.content, own, foreign.content);
      if (merged.text === foreign.content) {
        // own changes were empty after the merge: adopt the foreign file
        liveAdoptRef.current = true;
        editorApiRef.current?.liveAdopt(
          foreign.content,
          changedVaultBlocks(current.content, foreign.content),
        );
        setBase(foreign);
        invalidateFileSiblings(foreign.id);
        return true;
      }
      const saved = await storeAndAdopt(current, merged.text, foreign.contentHash);
      if (saved) {
        pushToast({
          text:
            merged.conflicts > 0
              ? t('vaults:mergeConflictSaved', { name: foreign.updatedBy ?? '' })
              : t('vaults:mergeSaved', { name: foreign.updatedBy ?? '' }),
        });
      }
      return saved;
    },
    [invalidateFileSiblings, pushToast, storeAndAdopt, t, vaultId],
  );
  liveMergeRef.current = liveMerge;

  // --- merge marker decisions (card V9) ------------------------------------
  const resolveConflict = useCallback(
    (index: number, decision: 'mine' | 'theirs'): void => {
      const api = editorApiRef.current;
      const current = baseRef.current;
      if (api === null || current === null || vaultId === undefined) {
        return;
      }
      const text = api.currentText();
      const next = resolveVaultConflict(text, index, decision === 'mine' ? 'mine' : 'discard');
      if (next === null || next === text) {
        return;
      }
      void storeAndAdopt(current, next, current.contentHash);
    },
    [storeAndAdopt, vaultId],
  );

  const conflictUiRef = useRef<{
    ownLabel: string;
    foreignLabel: string;
    useMine: string;
    discard: string;
    resolve: (index: number, decision: 'mine' | 'theirs') => void;
  } | null>(null);
  conflictUiRef.current = {
    ownLabel: t('vaults:conflictOwnLabel'),
    foreignLabel: t('vaults:conflictForeignLabel'),
    useMine: t('vaults:useMine'),
    discard: t('vaults:discardConflict'),
    resolve: resolveConflict,
  };

  // --- the live subscription for THIS file (tree events: VaultLiveBridge) --
  useEffect(() => {
    if (vaultId === undefined || nodeId === undefined) {
      return;
    }
    return subscribeVaultLive((event) => {
      if (event.vaultId !== vaultId || event.nodeId !== nodeId) {
        return;
      }
      if (event.kind === 'deleted') {
        setDeletedBy(event.author);
        return;
      }
      if (event.kind === 'renamed' || event.kind === 'moved') {
        // breadcrumb and path row follow the tree
        void fileQueryRef.current.refetch();
        return;
      }
      if (event.kind !== 'changed' || statusDirtyRef.current) {
        // a dirty editor merges when its autosave hits the 409 (card V9)
        return;
      }
      // fetch past the query cache: a cache update would re-baseline the
      // page through the fileData effect BEFORE this callback adopts, and
      // the base-hash effect would reload the editor — wiping cursor,
      // scroll and the flash again (card V9)
      void fetchVaultFile(vaultId, nodeId)
        .then((fresh) => {
          const current = baseRef.current;
          if (fresh.contentHash === current?.contentHash) {
            return;
          }
          const flash = changedVaultBlocks(current?.content ?? '', fresh.content);
          liveAdoptRef.current = true;
          editorApiRef.current?.liveAdopt(fresh.content, flash);
          setBase(fresh);
          setLiveNote({ author: event.author, count: flash.length });
          // keep the cache truthful WITHOUT letting it drive this adopt
          queryClient.setQueryData(vaultFileQueryKey(vaultId, nodeId), fresh);
          invalidateFileSiblings(fresh.id);
        })
        .catch(() => undefined);
    });
  }, [vaultId, nodeId, invalidateFileSiblings]);

  // the "edited by …" chip fades on its own
  useEffect(() => {
    if (liveNote === null) {
      return;
    }
    const timer = window.setTimeout(() => setLiveNote(null), 8000);
    return () => window.clearTimeout(timer);
  }, [liveNote]);

  const restoreDeleted = useCallback(async () => {
    if (vaultId === undefined || nodeId === undefined) {
      return;
    }
    try {
      await restoreVaultNode(vaultId, nodeId);
      setDeletedBy(null);
      void queryClient.invalidateQueries({ queryKey: vaultTreeQueryKey(vaultId) });
      void fileQueryRef.current.refetch();
    } catch {
      pushToast({ text: t('vaults:error') });
    }
  }, [vaultId, nodeId, queryClient, pushToast, t]);

  // --- wiki targets (spec 13 §7) --------------------------------------------
  const wikiRef = useRef<VaultWikiContext>(null as unknown as VaultWikiContext);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  wikiRef.current = {
    resolve: (target) => {
      const found = resolveWikiTarget(target, nodesRef.current);
      if (found === null) {
        return null;
      }
      return {
        nodeId: found.id,
        name: found.name,
        isImage: found.kind === 'attachment' && (found.mime ?? '').startsWith('image/'),
      };
    },
    open: (target) => {
      const found = resolveWikiTarget(target, nodesRef.current);
      if (found !== null && tenantKey !== undefined && vaultId !== undefined) {
        navigate(vaultFileHref(tenantKey, vaultId, found.id));
      }
    },
    attachmentUrl: (targetNodeId) => vaultAttachmentUrl(vaultId ?? '', targetNodeId),
    chipLabel: (info) => info.name.replace(/\.(md|markdown)$/i, ''),
    create: (target) => {
      // a broken link offers to create its file (card V8b)
      if (isMarkdown && editable && conflictBy === null) {
        setCreateError(null);
        setCreateTarget(target);
      }
    },
  };

  const onUpload = useCallback(
    async (file: File): Promise<{ nodeId: string; name: string }> => {
      const current = baseRef.current;
      const result = await uploadVaultAttachment(vaultId ?? '', current?.parentId ?? null, file);
      // the new node must be in the tree before the chip resolves it
      if (vaultId !== undefined) {
        void queryClient.invalidateQueries({ queryKey: vaultTreeQueryKey(vaultId) });
      }
      return { nodeId: result.id, name: result.name ?? file.name };
    },
    [vaultId, queryClient],
  );

  const onUploadError = useCallback(
    (filename: string) => {
      pushToast({ text: t('vaults:uploadFailed', { name: filename }) });
    },
    [pushToast, t],
  );

  // --- properties row pipeline (card V8b) -----------------------------------
  // A property change takes the text the editor currently represents, edits
  // only the touched frontmatter lines through V2 serialization and stores
  // the result; the editor then re-anchors its parse base without a reload.
  const applyFrontmatter = useCallback(
    async (next: FrontmatterDraft): Promise<void> => {
      const api = editorApiRef.current;
      if (api === null) {
        return;
      }
      const text = api.currentText();
      const doc = parseVaultMarkdown(text);
      try {
        const updated = serializeVaultMarkdown(text, doc, {
          frontmatter: { props: next.props, complex: next.complex },
          blocks: doc.blocks.map((block) => ({ id: block.id, node: block.node })),
        });
        if (updated === text) {
          return;
        }
        const result = await onSave(updated);
        if (result === 'saved') {
          editorApiRef.current?.adopt(updated, false);
        }
      } catch {
        pushToast({ text: t('vaults:error') });
      }
    },
    [onSave, pushToast, t],
  );

  // slash "Properties": without frontmatter the row is hidden, this entry
  // creates a `title:` property so it appears
  const addProperties = useCallback(() => {
    const api = editorApiRef.current;
    if (api === null) {
      return;
    }
    const doc = parseVaultMarkdown(api.currentText());
    if (doc.frontmatter !== undefined) {
      return; // the row is already visible
    }
    void applyFrontmatter({ props: [{ key: 'title', value: '' }], complex: [] });
  }, [applyFrontmatter]);

  // --- broken link -> create the file (card V8b) -----------------------------
  const submitCreateFile = useCallback(async (): Promise<boolean> => {
    if (createTarget === null || vaultId === undefined) {
      return false;
    }
    const leaf = (createTarget.split('/').pop() ?? '').replace(/\.md$/i, '').trim();
    if (leaf === '') {
      return false;
    }
    setCreatingFile(true);
    setCreateError(null);
    try {
      await createVaultFile(vaultId, baseRef.current?.parentId ?? null, `${leaf}.md`);
      setCreateTarget(null);
      void queryClient.invalidateQueries({ queryKey: vaultTreeQueryKey(vaultId) });
      return true;
    } catch (error) {
      setCreateError(
        error instanceof ApiError && error.code === 'conflict'
          ? t('vaults:createExists')
          : t('vaults:error'),
      );
      return false;
    } finally {
      setCreatingFile(false);
    }
  }, [createTarget, vaultId, queryClient, t]);

  // --- version restore (card V8b) --------------------------------------------
  // The server wrote a NEW version holding the old text; the editor adopts
  // it as a reload — its own (possibly newer) draft is discarded by design.
  const onVersionRestored = useCallback(
    (text: string, meta: { contentHash: string; version: number; updatedAt: number }): void => {
      const current = baseRef.current;
      if (current === null || vaultId === undefined) {
        return;
      }
      ownSaveRef.current = true;
      setBase({
        ...current,
        content: text,
        contentHash: meta.contentHash,
        version: meta.version,
        updatedAt: meta.updatedAt,
      });
      editorApiRef.current?.adopt(text, true);
      setVersionsOpen(false);
      void queryClient.invalidateQueries({
        queryKey: vaultVersionsQueryKey(vaultId, current.id),
      });
      void queryClient.invalidateQueries({ queryKey: vaultTreeQueryKey(vaultId) });
    },
    [vaultId, queryClient],
  );

  const toolbarHostRef = useRef<HTMLDivElement | null>(null);
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
  const attachHost = useCallback((host: HTMLDivElement | null) => {
    toolbarHostRef.current = host;
    setToolbarHost(host);
  }, []);

  // --- title (card V8 §2) ----------------------------------------------------
  const parsed = useMemo(
    () => (base === null ? null : parseVaultMarkdown(base.content)),
    [base?.content],
  );
  const titleBlock = parsed === null ? null : vaultTitleBlock(parsed);
  const headingTitle = titleBlock !== null ? plainTitle(titleBlock) : '';
  const virtualTitle =
    titleBlock === null && !isAttachment && !isFolder
      ? node !== undefined
        ? vaultDisplayName(node)
        : (base?.name ?? '')
      : '';

  // --- breadcrumb from the stored path ---------------------------------------
  const vaultName = tree.data?.vault.name ?? '';
  const pathSegments = (node?.path ?? base?.path ?? '').split('/').filter((part) => part !== '');
  const crumbs = [
    { label: vaultName },
    ...pathSegments.map((label, index) => ({
      label,
      to:
        index === pathSegments.length - 1 && node !== undefined
          ? vaultFileHref(tenantKey ?? '', vaultId ?? '', node.id)
          : undefined,
    })),
  ];

  const statusLabel =
    status === 'saving'
      ? t('vaults:saving')
      : status === 'saved'
        ? t('vaults:saved')
        : status === 'conflict'
          ? t('vaults:notSaved')
          : t('vaults:notSaved');

  const showEditor =
    !isAttachment && !isFolder && base !== null && nodes.length > 0 && vaultList.isFetched;

  return (
    <div className="page-screen vault-doc" data-testid="vault-doc-page">
      <PageBar crumbs={crumbs}>
        {editable && (
          <span
            className={`page-edit-status vault-doc__status vault-doc__status--${status}`}
            data-testid="vault-doc-status"
          >
            <span className="page-edit-status__dot" />
            {statusLabel}
          </span>
        )}
        {liveNote !== null && (
          <span className="page-bar__changed vault-doc__live" data-testid="vault-doc-live">
            {t('vaults:liveEditedBy', { name: liveNote.author, count: liveNote.count })}
          </span>
        )}
        {base !== null && (
          <span className="page-bar__changed" data-testid="vault-doc-last-change">
            {base.updatedBy !== null
              ? t('vaults:lastChangeBy', {
                  name: base.updatedBy,
                  when: lastChangeLabel(base.updatedAt, t),
                })
              : t('tree:lastChanged', { when: lastChangeLabel(base.updatedAt, t) })}
          </span>
        )}
        {isMarkdown && versionCount > 0 && (
          <button
            type="button"
            className={`btn btn--icon page-bar__versions${versionsOpen ? ' is-active' : ''}`}
            data-testid="vault-versions-btn"
            aria-pressed={versionsOpen}
            onClick={() => setVersionsOpen((open) => !open)}
          >
            {t('vaults:versionsButton', { count: versionCount })}
          </button>
        )}
        {!isAttachment && !isFolder && (
          <button
            type="button"
            className={`btn btn--icon page-bar__versions${viewSource ? ' is-active' : ''}`}
            data-testid="vault-doc-view-markdown"
            aria-pressed={viewSource}
            onClick={() => setViewSource((value) => !value)}
          >
            {viewSource ? t('vaults:editDocument') : t('vaults:viewMarkdown')}
          </button>
        )}
      </PageBar>

      {editable && (
        <div className="page-toolbar" ref={attachHost} data-testid="vault-doc-toolbar" />
      )}

      {conflictBy !== null && (
        <div className="vault-doc__conflict" role="alert" data-testid="vault-doc-conflict">
          <span>
            {conflictBy !== null
              ? t('vaults:conflictChangedBy', { name: conflictBy })
              : t('vaults:conflictAnonymous')}
          </span>
          <button type="button" className="btn" onClick={reload} data-testid="vault-doc-reload">
            {t('vaults:reload')}
          </button>
          <button type="button" className="btn" onClick={copyMyText} data-testid="vault-doc-copy">
            {t('vaults:copyMyText')}
          </button>
        </div>
      )}

      {deletedBy !== null && (
        <div className="vault-doc__conflict" role="alert" data-testid="vault-doc-deleted">
          <span>{t('vaults:fileDeletedBy', { name: deletedBy })}</span>
          {editable && (
            <button
              type="button"
              className="btn"
              onClick={() => void restoreDeleted()}
              data-testid="vault-doc-restore"
            >
              {t('vaults:restore')}
            </button>
          )}
          <button
            type="button"
            className="btn"
            onClick={copyMyText}
            data-testid="vault-doc-copy-deleted"
          >
            {t('vaults:copyMyText')}
          </button>
        </div>
      )}

      <div className="page-body">
        <div className="page-surface vault-doc__surface" data-testid="vault-doc-surface">
          {isAttachment ? (
            <AttachmentView />
          ) : isFolder ? (
            <p className="vault-doc__hint">{t('vaults:folderHint')}</p>
          ) : fileQuery.isError ? (
            <p className="vault-doc__hint">
              {t('vaults:error')}{' '}
              <button
                type="button"
                className="btn btn--icon"
                onClick={() => void fileQuery.refetch()}
              >
                {t('vaults:retry')}
              </button>
            </p>
          ) : !showEditor ? (
            <p className="vault-doc__hint">{t('vaults:loading')}</p>
          ) : (
            <>
              <PropertyRow
                text={draftRef.current ?? base!.content}
                editable={editable && conflictBy === null}
                onChange={(next) => void applyFrontmatter(next)}
              />
              {virtualTitle !== '' && titleBlock === null && (
                <h1 className="vault-doc__virtual-title" data-testid="vault-doc-virtual-title">
                  {virtualTitle}
                </h1>
              )}
              <div hidden={viewSource}>
                <VaultDocEditor
                  key={`${nodeId}:${reloadToken}`}
                  file={base!}
                  editable={editable}
                  nodes={nodes}
                  reloadToken={reloadToken}
                  toolbarHost={toolbarHost}
                  wikiRef={wikiRef}
                  onUpload={onUpload}
                  onUploadError={onUploadError}
                  draftRef={draftRef}
                  onStatus={onStatus}
                  onSave={onSave}
                  onAddProperties={addProperties}
                  editorApiRef={editorApiRef}
                  conflictUiRef={conflictUiRef}
                  onAttachmentUrl={(attachmentId) =>
                    vaultAttachmentUrl(vaultId ?? '', attachmentId)
                  }
                />
              </div>
              {viewSource && (
                <div className="vault-doc__source" data-testid="vault-doc-source">
                  <div className="vault-doc__source-bar">
                    <span>{t('vaults:sourceHint')}</span>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        void navigator.clipboard.writeText(base!.content);
                        pushToast({ text: t('vaults:copiedText') });
                      }}
                      data-testid="vault-doc-copy-source"
                    >
                      {t('vaults:copy')}
                    </button>
                  </div>
                  <pre className="vault-doc__source-pre" data-testid="vault-doc-source-pre">
                    {base!.content}
                  </pre>
                </div>
              )}
              {backlinks.length > 0 && (
                <section className="vault-backlinks" data-testid="vault-backlinks">
                  <button
                    type="button"
                    className="vault-backlinks__toggle"
                    data-testid="vault-backlinks-toggle"
                    aria-expanded={backlinksOpen}
                    onClick={() => setBacklinksOpen((open) => !open)}
                  >
                    <span>{t('vaults:backlinksTitle', { count: backlinks.length })}</span>
                    <span aria-hidden>{backlinksOpen ? '▾' : '▸'}</span>
                  </button>
                  {backlinksOpen && (
                    <ul className="vault-backlinks__list">
                      {backlinks.map((link) => (
                        <li key={`${link.fileId}:${link.anchor ?? ''}`}>
                          <button
                            type="button"
                            className="vault-backlinks__link"
                            onClick={() =>
                              navigate(vaultFileHref(tenantKey ?? '', vaultId ?? '', link.fileId))
                            }
                          >
                            <span>{link.name.replace(/\.md$/i, '')}</span>
                            <span className="vault-backlinks__path">{link.path}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}
            </>
          )}
        </div>
        {versionsOpen && versionsQuery.data !== undefined && (
          <VaultVersionsPanel
            vaultId={vaultId ?? ''}
            nodeId={nodeId ?? ''}
            versions={versionsQuery.data.versions}
            editable={editable}
            onClose={() => setVersionsOpen(false)}
            onRestored={onVersionRestored}
          />
        )}
      </div>
      {createTarget !== null && (
        <FormDialog
          title={t('vaults:createFromFile')}
          submitLabel={t('vaults:createFileConfirm')}
          busyLabel={t('common:creating')}
          canSubmit
          pending={creatingFile}
          error={createError}
          onClose={() => setCreateTarget(null)}
          onSubmit={() => void submitCreateFile()}
        >
          <p>{t('vaults:createFromFileHint', { target: createTarget })}</p>
        </FormDialog>
      )}
      <span data-testid="vault-doc-heading-title" hidden>
        {headingTitle}
      </span>
    </div>
  );
}

/** The card V7 viewer, unchanged: images inline, everything else downloads. */
function AttachmentView(): ReactElement {
  const { t } = useTranslation();
  const { vaultId, nodeId } = useParams<{ vaultId: string; nodeId: string }>();
  const tree = useVaultTree(vaultId, true);
  const node = tree.data?.nodes.find((candidate) => candidate.id === nodeId);
  const name = node !== undefined ? vaultDisplayName(node) : '';
  const isImage = (node?.mime ?? '').startsWith('image/');
  return (
    <article className="vault-file-view">
      <header className="vault-file-view__header">
        <IconVaultFile />
        <h1>{name}</h1>
        <a
          className="btn"
          href={vaultAttachmentUrl(vaultId ?? '', nodeId ?? '')}
          download={node?.name ?? true}
        >
          {t('vaults:download')}
        </a>
      </header>
      {isImage ? (
        <img
          className="vault-file-view__image"
          src={vaultAttachmentUrl(vaultId ?? '', nodeId ?? '')}
          alt={name}
        />
      ) : (
        <p className="vault-file-view__hint">{t('vaults:attachmentHint')}</p>
      )}
    </article>
  );
}
