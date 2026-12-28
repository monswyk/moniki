import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Link } from 'react-router';
import { api } from '../api/client';
import { useAuthMe } from '../auth';
import { copyToClipboard } from '../clipboard';
import { BRAND_INK, BRAND_INK_OPACITY, BRAND_MARK_GREEN } from '../../shared/brand';
import { ErrorNote, LoadingNote } from './shared';
import '../styles/settings-extra.css';

/**
 * Page "About" (card F6, screens About.dc.html / AboutLight.dc.html): the
 * build-time stack manifest and version from `system.about` for every
 * signed-in user, plus live instance tiles (Node.js, database, memory,
 * uptime, MCP state) for instance admins only — the instance request is
 * never sent for anyone else. A failing instance request never hides
 * version and stack. Admin values refresh every 30 s while the tab is the
 * active one (`refetchIntervalInBackground` stays off).
 */

// i18n-keys: settings:aboutNav settings:groupMoniki settings:about.tagline settings:about.source settings:about.copy settings:about.copied settings:about.instanceLabel settings:about.tileNode settings:about.nodeRuntime settings:about.tileDatabase settings:about.dbConnected settings:about.dbNotConnected settings:about.tileMemory settings:about.memoryLimit settings:about.noLimit settings:about.tileUptime settings:about.uptimeSince settings:about.tileMcp settings:about.mcpEnabled settings:about.mcpDisabled settings:about.manageAccess settings:about.unknown settings:about.groupServer settings:about.groupWeb settings:about.groupEditor settings:about.groupBuild settings:about.colComponent settings:about.colVersion settings:about.colLicense settings:about.unitDays settings:about.unitHours settings:about.unitMinutes settings:about.unitSeconds settings:aboutStackPurposeHttpApi settings:aboutStackPurposeDatabaseAccess settings:aboutStackPurposePgDriver settings:aboutStackPurposeLiveCollaboration settings:aboutStackPurposeAiAccess settings:aboutStackPurposeUserInterface settings:aboutStackPurposeNavigation settings:aboutStackPurposeDataLoading settings:aboutStackPurposeDragDrop settings:aboutStackPurposeTranslations settings:aboutStackPurposeTextEditor settings:aboutStackPurposeDocumentModel settings:aboutStackPurposeSimultaneousEditing settings:aboutStackPurposeDiagramsUml settings:aboutStackPurposeBpmnDiagrams settings:aboutStackPurposeLanguage settings:aboutStackPurposeBundler

interface StackComponent {
  package: string;
  name: string;
  /** Full i18n key of the purpose line (card F5). */
  purposeKey: string;
  version: string;
  license: string | null;
}

interface StackGroup {
  id: string;
  components: StackComponent[];
}

interface AboutResponse {
  version: string;
  license: string;
  repositoryUrl: string;
  groups: StackGroup[];
}

interface InstanceResponse {
  nodeVersion: string;
  database: { product: string; serverVersion: string | null; connected: boolean };
  memory: { rssBytes: number; limitBytes: number | null };
  uptimeSeconds: number;
  mcp: { instanceEnabled: boolean; tenantEnabled: boolean | null };
}

const aboutQueryKey = ['system', 'about'] as const;
const instanceQueryKey = ['system', 'instance'] as const;

/** Section titles per manifest group id (docs/spec/01 "About"). */
const GROUP_TITLE_KEYS: Record<string, string> = {
  server: 'settings:about.groupServer',
  web: 'settings:about.groupWeb',
  editor: 'settings:about.groupEditor',
  build: 'settings:about.groupBuild',
};

/** The screen lays the four tables out as two flowing columns. */
const LEFT_COLUMN_IDS = ['server', 'editor'];
const RIGHT_COLUMN_IDS = ['web', 'build'];

/** Uptime as in the screen, e.g. "3 d 4 h": days plus hours when at least
 * a day ran, hours plus minutes within a day, minutes within an hour, and
 * plain seconds below that. */
export function formatUptime(seconds: number, t: TFunction): string {
  const totalMinutes = Math.floor(seconds / 60);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return `${days} ${t('settings:about.unitDays')} ${hours} ${t('settings:about.unitHours')}`;
  }
  if (hours > 0) {
    return `${hours} ${t('settings:about.unitHours')} ${minutes} ${t('settings:about.unitMinutes')}`;
  }
  if (minutes > 0) {
    return `${minutes} ${t('settings:about.unitMinutes')}`;
  }
  return `${Math.floor(seconds)} ${t('settings:about.unitSeconds')}`;
}

const formatMegabytes = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MB`;

/** The effective MCP state of the current tenant: the instance switch wins,
 * the tenant switch may only narrow it (mirrors the MCP route); without a
 * tenant the instance switch alone decides. */
const mcpActive = (instance: InstanceResponse): boolean =>
  instance.mcp.instanceEnabled && instance.mcp.tenantEnabled !== false;

/** Plain text of "Copy details": identity, stack and — instance admins
 * only, when `instance` is present — the live instance values. */
export function buildCopyText(
  about: AboutResponse,
  instance: InstanceResponse | null,
  t: TFunction,
): string {
  const lines: string[] = [`Moniki ${about.version}`, about.license, about.repositoryUrl];
  for (const group of about.groups) {
    lines.push('', t(GROUP_TITLE_KEYS[group.id] ?? group.id));
    for (const component of group.components) {
      lines.push(
        `${component.name} (${t(component.purposeKey)}): ${component.version} (${component.license ?? t('settings:about.unknown')})`,
      );
    }
  }
  if (instance !== null) {
    lines.push(
      '',
      t('settings:about.instanceLabel'),
      `Node.js: ${instance.nodeVersion}`,
      `${t('settings:about.tileDatabase')}: ${instance.database.product} ${instance.database.serverVersion ?? t('settings:about.unknown')} (${instance.database.connected ? t('settings:about.dbConnected') : t('settings:about.dbNotConnected')})`,
      `${t('settings:about.tileMemory')}: ${formatMegabytes(instance.memory.rssBytes)} (${instance.memory.limitBytes === null ? t('settings:about.noLimit') : t('settings:about.memoryLimit', { value: formatMegabytes(instance.memory.limitBytes) })})`,
      `${t('settings:about.tileUptime')}: ${formatUptime(instance.uptimeSeconds, t)}`,
      `${t('settings:about.tileMcp')}: ${mcpActive(instance) ? t('settings:about.mcpEnabled') : t('settings:about.mcpDisabled')}`,
    );
  }
  return lines.join('\n');
}

export function AboutPage() {
  const { t } = useTranslation();
  const me = useAuthMe();
  const isInstanceAdmin = me.data?.user.isInstanceAdmin === true;

  const about = useQuery({
    queryKey: aboutQueryKey,
    queryFn: () => api<AboutResponse>('/api/system/about'),
    enabled: me.data !== undefined,
    retry: false,
  });
  // Members never trigger this request (`enabled` keeps it disabled).
  const instance = useQuery({
    queryKey: instanceQueryKey,
    queryFn: () => api<InstanceResponse>('/api/system/instance'),
    enabled: isInstanceAdmin,
    retry: false,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });

  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    if (about.data === undefined) {
      return;
    }
    void copyToClipboard(buildCopyText(about.data, instance.data ?? null, t)).then(() => {
      setCopied(true);
    });
  };

  const groups = about.data?.groups ?? [];
  const byId = new Map(groups.map((group) => [group.id, group]));
  const column = (ids: string[]): StackGroup[] => {
    const known = ids.map((id) => byId.get(id)).filter((group) => group !== undefined);
    // Manifest groups the UI does not know a column for still render.
    const extra =
      ids === RIGHT_COLUMN_IDS
        ? groups.filter((g) => !Object.keys(GROUP_TITLE_KEYS).includes(g.id))
        : [];
    return [...known, ...extra];
  };
  const memoryFoot = (data: InstanceResponse): string =>
    data.memory.limitBytes === null
      ? t('settings:about.noLimit')
      : t('settings:about.memoryLimit', { value: formatMegabytes(data.memory.limitBytes) });

  return (
    <>
      {about.isLoading ? (
        <LoadingNote />
      ) : about.isError ? (
        <ErrorNote error={about.error} />
      ) : (
        about.data !== undefined && (
          <div className="about-hero">
            <svg width="64" height="64" viewBox="0 0 100 100" aria-hidden="true">
              <rect width="100" height="100" rx="24" fill={BRAND_MARK_GREEN} />
              <path
                d="M19 30.5c0-3 2.6-5 5.4-4.3L46 32v44l-21.6-5.4C21.4 69.9 19 67.7 19 65z"
                fill={BRAND_INK}
              />
              <path
                d="M81 30.5c0-3-2.6-5-5.4-4.3L54 32v44l21.6-5.4c3-.7 5.4-2.9 5.4-5.6z"
                fill={BRAND_INK}
                fillOpacity={BRAND_INK_OPACITY}
              />
            </svg>
            <div className="about-hero__text">
              {/* Brand wording plus the real version (docs/spec/01 footer rule). */}
              <h1>{`Moniki ${about.data.version}`}</h1>
              <p className="about-hero__meta">
                {t('settings:about.tagline')} · {about.data.license} ·{' '}
                <a href={about.data.repositoryUrl} target="_blank" rel="noopener">
                  {t('settings:about.source')}
                </a>
              </p>
            </div>
            <button type="button" className="about-copy" onClick={copy}>
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                strokeWidth="2"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M9 9h11v11H9zM15 9V4H4v11h5"></path>
              </svg>
              {copied ? t('settings:about.copied') : t('settings:about.copy')}
            </button>
          </div>
        )
      )}
      {isInstanceAdmin && (
        <section className="about-instance" aria-label={t('settings:about.instanceLabel')}>
          {instance.isLoading ? (
            <LoadingNote />
          ) : instance.isError ? (
            <ErrorNote error={instance.error} />
          ) : (
            instance.data !== undefined && (
              <div className="about-tiles">
                <div className="about-tile">
                  <span className="about-tile__label">{t('settings:about.tileNode')}</span>
                  <span className="about-tile__value">{instance.data.nodeVersion}</span>
                  <span className="about-tile__foot">{t('settings:about.nodeRuntime')}</span>
                </div>
                <div className="about-tile">
                  <span className="about-tile__label">{t('settings:about.tileDatabase')}</span>
                  <span className="about-tile__value">
                    {instance.data.database.product}{' '}
                    {instance.data.database.serverVersion ?? t('settings:about.unknown')}
                  </span>
                  <span className="about-tile__foot">
                    {instance.data.database.connected
                      ? t('settings:about.dbConnected')
                      : t('settings:about.dbNotConnected')}
                  </span>
                </div>
                <div className="about-tile">
                  <span className="about-tile__label">{t('settings:about.tileMemory')}</span>
                  <span className="about-tile__value">
                    {formatMegabytes(instance.data.memory.rssBytes)}
                  </span>
                  <span className="about-tile__foot">{memoryFoot(instance.data)}</span>
                </div>
                <div className="about-tile">
                  <span className="about-tile__label">{t('settings:about.tileUptime')}</span>
                  <span className="about-tile__value">
                    {formatUptime(instance.data.uptimeSeconds, t)}
                  </span>
                  <span className="about-tile__foot">{t('settings:about.uptimeSince')}</span>
                </div>
                <div className="about-tile">
                  <span className="about-tile__label">{t('settings:about.tileMcp')}</span>
                  <span className="about-tile__value">
                    {mcpActive(instance.data)
                      ? t('settings:about.mcpEnabled')
                      : t('settings:about.mcpDisabled')}
                  </span>
                  <span className="about-tile__foot">
                    {/* Until card F7 the MCP administration lives under /settings/tokens. */}
                    <Link to="/settings/tokens">{t('settings:about.manageAccess')}</Link>
                  </span>
                </div>
              </div>
            )
          )}
        </section>
      )}
      {about.data !== undefined && !about.isError && (
        <div className="about-grid">
          {[LEFT_COLUMN_IDS, RIGHT_COLUMN_IDS].map((ids, index) => (
            <div className="about-col" key={index}>
              {column(ids).map((group) => (
                <section className="about-section" key={group.id}>
                  <h2>{t(GROUP_TITLE_KEYS[group.id] ?? group.id)}</h2>
                  <table className="about-table">
                    <thead>
                      <tr>
                        <th scope="col">{t('settings:about.colComponent')}</th>
                        <th scope="col">{t('settings:about.colVersion')}</th>
                        <th scope="col">{t('settings:about.colLicense')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {group.components.map((component) => (
                        <tr key={component.package}>
                          <th scope="row">
                            <div className="about-table__name">{component.name}</div>
                            <div className="about-table__purpose">{t(component.purposeKey)}</div>
                          </th>
                          <td className="about-table__version">{component.version}</td>
                          <td className="about-table__license">
                            {component.license ?? t('settings:about.unknown')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              ))}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
