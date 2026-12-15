import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { NavLink, Outlet } from 'react-router';
import type { TenantSettings, ThemeId } from '../../shared/preferences/schema';
import { api } from '../api/client';
import { useAuthMe } from '../auth';
import { Wordmark } from '../components/Wordmark';
import { isDarkTheme, THEME_IDS, useTheme } from '../theme';
import { ErrorNote } from './shared';

/**
 * Settings area `/settings/*` (card U8, Themes.dc.html + the settings menu of
 * Tenants.dc.html): a 240 px menu on `--side` plus one page per menu item.
 * The personal group is visible to everyone; MANDANT is for tenant admins,
 * INSTANZ for instance admins. Menu items whose page does not exist yet
 * (account, fonts, language, tokens, users, tenants — cards U9-U12) link to
 * routes that render nothing; there are intentionally no placeholder pages.
 */

interface MenuEntry {
  to: string;
  /** i18n key suffix in the `settings` namespace. */
  key: string;
}

const PERSONAL_ENTRIES: MenuEntry[] = [
  { to: '/settings/account', key: 'account' },
  { to: '/settings/appearance', key: 'appearance' },
  { to: '/settings/fonts', key: 'fonts' },
  { to: '/settings/language', key: 'language' },
  { to: '/settings/tokens', key: 'apiTokens' },
];

const TENANT_ENTRIES: MenuEntry[] = [
  { to: '/settings/users', key: 'users' },
  { to: '/settings/defaults', key: 'tenantDefaults' },
];

const INSTANCE_ENTRIES: MenuEntry[] = [{ to: '/settings/tenants', key: 'tenants' }];

// i18n-keys: settings:account settings:appearance settings:fonts settings:language settings:apiTokens settings:users settings:tenantDefaults settings:tenants settings:groupDark settings:groupLight settings:themeName.moniki settings:themeName.fjord settings:themeName.mitternacht settings:themeName.kupfer settings:themeName.monikihell settings:themeName.salbei settings:themeName.sand settings:themeName.lavendel
function MenuLink({ entry }: { entry: MenuEntry }) {
  const { t } = useTranslation();
  return (
    <NavLink
      to={entry.to}
      className={({ isActive }) => `settings-nav__item${isActive ? ' is-active' : ''}`}
    >
      {t(`settings:${entry.key}`)}
    </NavLink>
  );
}

function SettingsMenu() {
  const { t } = useTranslation();
  const me = useAuthMe();
  const isTenantAdmin = me.data?.tenant?.role === 'admin';
  const isInstanceAdmin = me.data?.user.isInstanceAdmin === true;
  return (
    <nav className="settings-nav" aria-label={t('settings:navLabel')}>
      {PERSONAL_ENTRIES.map((entry) => (
        <MenuLink key={entry.key} entry={entry} />
      ))}
      {isTenantAdmin && (
        <>
          <p className="settings-nav__group">{t('settings:groupTenant')}</p>
          {TENANT_ENTRIES.map((entry) => (
            <MenuLink key={entry.key} entry={entry} />
          ))}
        </>
      )}
      {isInstanceAdmin && (
        <>
          <p className="settings-nav__group">{t('settings:groupInstance')}</p>
          {INSTANCE_ENTRIES.map((entry) => (
            <MenuLink key={entry.key} entry={entry} />
          ))}
        </>
      )}
    </nav>
  );
}

/** Shell of every settings page (Themes.dc.html): 56 px header with the
 * wordmark and the muted "/ Settings" context, then the menu column plus the
 * content area; below the wrap point the menu moves under the content. */
export function SettingsLayout() {
  const { t } = useTranslation();
  return (
    <div className="settings-shell">
      <header className="settings-header">
        <Wordmark size="header" />
        <span className="settings-header__context">/ {t('settings:title')}</span>
      </header>
      <div className="settings-body">
        <SettingsMenu />
        <main className="settings-main">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

/** Preview strip colors come from the theme the tile offers: the preview
 * element carries `data-theme`, so the tokens.css block of that theme
 * resolves inside it (README §Themes — no duplicated hex values). */
function ThemePreview({ id }: { id: ThemeId }) {
  return (
    <span className="theme-preview" data-theme={id} aria-hidden="true">
      <span className="theme-preview__side">
        <span className="theme-preview__bar theme-preview__bar--muted theme-preview__bar--w70" />
        <span className="theme-preview__bar theme-preview__bar--soft theme-preview__bar--w85" />
        <span className="theme-preview__bar theme-preview__bar--muted theme-preview__bar--w55" />
      </span>
      <span className="theme-preview__panel">
        <span className="theme-preview__bar theme-preview__bar--text theme-preview__bar--title" />
        <span className="theme-preview__bar theme-preview__bar--dim theme-preview__bar--w90" />
        <span className="theme-preview__bar theme-preview__bar--dim theme-preview__bar--w75" />
        <span className="theme-preview__bar theme-preview__bar--accent theme-preview__bar--w28" />
      </span>
    </span>
  );
}

const DARK_ORDER: ThemeId[] = THEME_IDS.filter(isDarkTheme);
const LIGHT_ORDER: ThemeId[] = THEME_IDS.filter((id) => !isDarkTheme(id));

/** The two theme groups of Themes.dc.html — dark first, then light; four
 * tiles each with the mini preview and a 2 px accent ring when selected. */
function ThemePicker({
  selected,
  onPick,
}: {
  selected: ThemeId | undefined;
  onPick: (theme: ThemeId) => void;
}) {
  const { t } = useTranslation();
  const groups: { key: string; ids: ThemeId[] }[] = [
    { key: 'groupDark', ids: DARK_ORDER },
    { key: 'groupLight', ids: LIGHT_ORDER },
  ];
  return (
    <>
      {groups.map((group) => (
        <section key={group.key} className="theme-group">
          <h2 className="settings-section__label">{t(`settings:${group.key}`)}</h2>
          <div className="theme-grid">
            {group.ids.map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={selected === id}
                className="theme-tile"
                onClick={() => onPick(id)}
              >
                <ThemePreview id={id} />
                <span className="theme-tile__name">{t(`settings:themeName.${id}`)}</span>
              </button>
            ))}
          </div>
        </section>
      ))}
    </>
  );
}

/** Page "Appearance" (Themes.dc.html): the picker writes through the U3
 * provider (immediate apply + preferences.update), the card below toggles
 * follow system. */
export function AppearancePage() {
  const { t } = useTranslation();
  const { preference, selectTheme, setFollowSystem, theme } = useTheme();
  return (
    <>
      <div className="settings-page-title">
        <h1>{t('settings:appearance')}</h1>
        <p>{t('settings:appearanceSub')}</p>
      </div>
      <ThemePicker selected={theme} onPick={selectTheme} />
      <section className="follow-card">
        <label className="follow-card__label">
          <input
            type="checkbox"
            checked={preference.mode === 'system'}
            onChange={(event) => setFollowSystem(event.target.checked)}
          />
          {t('settings:followSystem')}
        </label>
        <p className="follow-card__hint">{t('settings:followSystemHint')}</p>
      </section>
    </>
  );
}

/** Shape of GET/PUT /api/tenant/settings (src/server/services/preferences). */
interface TenantSettingsResponse {
  settings: TenantSettings;
}

function tenantSettingsQueryKey(tenantKey: string | null) {
  return ['tenant-settings', tenantKey] as const;
}

/** Page "Default theme and font" (tenant admins): the same picker writing
 * the tenant defaults through tenantSettings.update; the font part joins in
 * card U9. */
export function TenantDefaultsPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const me = useAuthMe();
  const isTenantAdmin = me.data?.tenant?.role === 'admin';
  const queryKey = tenantSettingsQueryKey(me.data?.tenant?.key ?? null);

  const settings = useQuery({
    queryKey,
    queryFn: () => api<TenantSettingsResponse>('/api/tenant/settings'),
    enabled: isTenantAdmin,
    retry: false,
  });
  const update = useMutation({
    mutationFn: (theme: ThemeId) =>
      api<TenantSettingsResponse>('/api/tenant/settings', {
        method: 'PUT',
        body: { defaultTheme: theme },
      }),
    // The PUT answer carries the merged defaults — apply it directly.
    onSuccess: (response) => queryClient.setQueryData(queryKey, response),
  });

  // The menu hides the entry for everyone else; the page itself stays empty
  // for a directly typed URL (no placeholder content on non-admin routes).
  if (!isTenantAdmin) {
    return null;
  }
  return (
    <>
      <div className="settings-page-title">
        <h1>{t('settings:tenantDefaultsTitle')}</h1>
      </div>
      {settings.isError && <ErrorNote error={settings.error} />}
      {update.isError && <ErrorNote error={update.error} />}
      <ThemePicker
        selected={settings.data?.settings.defaultTheme}
        onPick={(theme) => update.mutate(theme)}
      />
    </>
  );
}
