import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../api/client';
import { useAuthMe } from '../auth';
import { ErrorNote, LoadingNote } from './shared';
import '../styles/settings-extra.css';

/**
 * Page "Language" (card E1): the installed interface languages (GET
 * `/api/languages`, en built-in first) plus — for instance admins only — the
 * default interface language of the whole instance (PUT
 * `/api/languages/default`, `{ code }` or `{ code: null }` for "follow the
 * browser"). The choice is written immediately on change, the same way the
 * font picker of FontsPage writes its preference. Everyone else only reads a
 * hint; the raw `status` of the API renders as a translated pill.
 */

// i18n-keys: settings:language.title settings:language.subtitle settings:language.empty settings:language.colName settings:language.colCode settings:language.colVersion settings:language.colStatus settings:language.statusBuiltIn settings:language.statusEnabled settings:language.statusDisabled settings:language.defaultSection settings:language.defaultAria settings:language.browserDefault settings:language.adminSetsDefault

type LanguageStatus = 'built-in' | 'enabled' | 'disabled';

interface LanguageRow {
  code: string;
  name: string;
  version: string;
  status: LanguageStatus;
  builtIn: boolean;
}

interface LanguagesResponse {
  defaultLanguage: string | null;
  languages: LanguageRow[];
}

interface DefaultLanguageResponse {
  defaultLanguage: string | null;
}

const languagesQueryKey = ['languages'] as const;

const STATUS_LABEL_KEYS: Record<LanguageStatus, string> = {
  'built-in': 'settings:language.statusBuiltIn',
  enabled: 'settings:language.statusEnabled',
  disabled: 'settings:language.statusDisabled',
};

export function LanguagePage() {
  const { t } = useTranslation();
  const me = useAuthMe();
  const queryClient = useQueryClient();
  const isInstanceAdmin = me.data?.user.isInstanceAdmin === true;

  const languages = useQuery({
    queryKey: languagesQueryKey,
    queryFn: () => api<LanguagesResponse>('/api/languages'),
    enabled: me.data !== undefined,
    retry: false,
  });

  const update = useMutation({
    mutationFn: (code: string | null) =>
      api<DefaultLanguageResponse>('/api/languages/default', { method: 'PUT', body: { code } }),
    // The PUT answer carries the stored default — write it into the cache so
    // the select follows the server value (FontsPage update pattern).
    onSuccess: (response) => {
      queryClient.setQueryData<LanguagesResponse>(languagesQueryKey, (previous) =>
        previous === undefined
          ? previous
          : { ...previous, defaultLanguage: response.defaultLanguage },
      );
    },
  });

  const rows = languages.data?.languages ?? [];
  // Selectable defaults: the built-in en plus every enabled language.
  const selectable = rows.filter((row) => row.code === 'en' || row.status === 'enabled');

  return (
    <>
      <div className="settings-page-title">
        <h1>{t('settings:language.title')}</h1>
        <p>{t('settings:language.subtitle')}</p>
      </div>
      {languages.isError && <ErrorNote error={languages.error} />}
      {update.isError && <ErrorNote error={update.error} />}
      {languages.isLoading ? (
        <LoadingNote />
      ) : rows.length === 0 ? (
        // Guard only — a running instance always ships the built-in en.
        <p className="lang-empty">{t('settings:language.empty')}</p>
      ) : (
        <table className="lang-table">
          <thead>
            <tr>
              <th>{t('settings:language.colName')}</th>
              <th>{t('settings:language.colCode')}</th>
              <th>{t('settings:language.colVersion')}</th>
              <th>{t('settings:language.colStatus')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.code}>
                <td>{row.name}</td>
                <td className="lang-table__muted">{row.code}</td>
                <td className="lang-table__muted">{row.version}</td>
                <td>
                  <span className={`lang-badge lang-badge--${row.status}`}>
                    {t(STATUS_LABEL_KEYS[row.status])}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {isInstanceAdmin ? (
        <section className="lang-default">
          <h2 className="settings-section__label">{t('settings:language.defaultSection')}</h2>
          <select
            aria-label={t('settings:language.defaultAria')}
            className="lang-default__select"
            value={languages.data?.defaultLanguage ?? ''}
            disabled={update.isPending}
            onChange={(event) => {
              const value = event.target.value;
              update.mutate(value === '' ? null : value);
            }}
          >
            <option value="">{t('settings:language.browserDefault')}</option>
            {selectable.map((row) => (
              <option key={row.code} value={row.code}>
                {row.name}
              </option>
            ))}
          </select>
        </section>
      ) : (
        <p className="lang-empty">{t('settings:language.adminSetsDefault')}</p>
      )}
    </>
  );
}
