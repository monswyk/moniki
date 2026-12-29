/**
 * The vault file viewer (card V7, route `/t/<tenant>/v/<vault id>/<node
 * id>`): until the real editor arrives in card V8 a markdown file is shown
 * read-only as plain text, an image attachment opens in an image viewer and
 * every other attachment downloads (spec 13 §2). The route is built from
 * ids, so it stays stable through renames and moves.
 */

import { useParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import type { ReactElement } from 'react';
import { useVaultFile, useVaultTree, vaultDisplayName } from '../api/vaults';
import { vaultAttachmentUrl } from '../routes';
import { IconVaultFile } from '../components/icons';

export function VaultFilePage(): ReactElement {
  const { t } = useTranslation();
  const { vaultId, nodeId } = useParams<{ vaultId: string; nodeId: string }>();
  const file = useVaultFile(vaultId, nodeId);
  // The kind of the routed node (file vs attachment) comes from the vault
  // tree — the very query the sidebar branch already warmed, so this costs
  // nothing when the row was clicked from the tree.
  const tree = useVaultTree(vaultId, vaultId !== undefined && nodeId !== undefined);
  const node = tree.data?.nodes.find((candidate) => candidate.id === nodeId);
  const name = node !== undefined ? vaultDisplayName(node) : (file.data?.name ?? '');
  const mime = node?.mime ?? null;

  const isAttachment = node?.kind === 'attachment';
  const isImage = isAttachment && mime !== null && mime.startsWith('image/');

  return (
    <article className="vault-file-view">
      <header className="vault-file-view__header">
        <IconVaultFile />
        <h1>{name}</h1>
        {isAttachment && (
          <a
            className="btn"
            href={vaultAttachmentUrl(vaultId ?? '', nodeId ?? '')}
            download={node?.name ?? true}
          >
            {t('vaults:download')}
          </a>
        )}
      </header>
      {isAttachment ? (
        isImage ? (
          <img
            className="vault-file-view__image"
            src={vaultAttachmentUrl(vaultId ?? '', nodeId ?? '')}
            alt={name}
          />
        ) : (
          <p className="vault-file-view__hint">{t('vaults:attachmentHint')}</p>
        )
      ) : file.isPending ? (
        <p className="vault-file-view__status">{t('vaults:loading')}</p>
      ) : file.isError ? (
        <p className="vault-file-view__status">
          {t('vaults:error')}{' '}
          <button type="button" className="btn btn--icon" onClick={() => void file.refetch()}>
            {t('vaults:retry')}
          </button>
        </p>
      ) : (
        <pre className="vault-file-view__content">
          {file.data?.content === '' || file.data === undefined
            ? t('vaults:emptyFile')
            : file.data.content}
        </pre>
      )}
    </article>
  );
}
