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
  uploadVaultAttachment,
  useVaultFile,
  useVaults,
  useVaultsEnabled,
  useVaultTree,
  vaultDisplayName,
  vaultFileQueryKey,
  vaultTreeQueryKey,
  writeVaultFile,
} from '../api/vaults';
import type { VaultFileResponse, VaultNodeRow } from '../api/vaults';
import { vaultAttachmentUrl, vaultFileHref } from '../routes';
import { PageBar } from '../components/page-bar';
import { lastChangeLabel } from '../components/OverviewList';
import { IconVaultFile } from '../components/icons';
import { useToast } from '../components/toast';
import { parseVaultMarkdown } from '../../shared/vault-markdown';
import { VaultDocEditor, vaultTitleBlock } from '../vault-doc/VaultDocEditor';
import type { VaultDocStatus, VaultSaveResult } from '../vault-doc/VaultDocEditor';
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
    const known = lastHashRef.current === null || ownSaveRef.current;
    lastHashRef.current = hash;
    ownSaveRef.current = false;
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
        return 'saved';
      } catch (error) {
        ownSaveRef.current = false;
        if (error instanceof ApiError && error.code === 'version_conflict') {
          const details = error.details as { changed_by?: string } | undefined;
          setConflictBy(details?.changed_by !== undefined ? details.changed_by : null);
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
  };

  const onUploadImage = useCallback(
    async (image: File): Promise<string> => {
      const current = baseRef.current;
      const result = await uploadVaultAttachment(vaultId ?? '', current?.parentId ?? null, image);
      return result.id;
    },
    [vaultId],
  );

  const onUploadError = useCallback(
    (filename: string) => {
      pushToast({ text: t('vaults:uploadFailed', { name: filename }) });
    },
    [pushToast, t],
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
                  onUploadImage={onUploadImage}
                  onUploadError={onUploadError}
                  draftRef={draftRef}
                  onStatus={onStatus}
                  onSave={onSave}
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
            </>
          )}
        </div>
      </div>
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
