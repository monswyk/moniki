import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../api/client';
import type { SystemInfo } from '../auth';

/**
 * Build stamp from `GET /api/system/info` (docs/spec/01: the footer shows
 * the version only; the commit SHA stays in `/healthz` and MCP `serverInfo`).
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
  return <footer>{t('common:versionLine', { version: info.data.version })}</footer>;
}
