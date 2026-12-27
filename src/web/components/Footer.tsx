import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../api/client';
import type { SystemInfo } from '../auth';
import { DEFAULT_SOURCE_URL } from '../source';

/**
 * Build stamp from `GET /api/system/info` (docs/spec/01: the footer shows
 * the version only; the commit SHA stays in `/healthz` and MCP `serverInfo`).
 * The version line is a link to the source of this version (card L1,
 * AGPL-3.0 section 13): users of a network offering — including logged-out
 * pages such as the login — must see where the source lives. The address
 * follows SOURCE_URL; the look stays unchanged except for the hover.
 */
export function Footer() {
  const { t } = useTranslation();
  const info = useQuery({
    queryKey: ['system', 'info'],
    queryFn: () => api<SystemInfo>('/api/system/info'),
    retry: false,
    staleTime: 60_000,
  });

  if (info.isPending) {
    return <footer>{t('common:loading')}</footer>;
  }
  if (info.isError || info.data === undefined) {
    return null;
  }

  return (
    <footer>
      <a
        className="app-footer__source"
        href={info.data.sourceUrl || DEFAULT_SOURCE_URL}
        rel="noopener noreferrer"
        title={t('common:sourceLinkTitle')}
      >
        {t('common:versionLine', { version: info.data.version })}
      </a>
    </footer>
  );
}
