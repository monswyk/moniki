import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { useEffect, useState, type CSSProperties } from 'react';
import type { FontComboId, TenantSettings, ThemeId } from '../../shared/preferences/schema';
import { api, apiUpload } from '../api/client';
import { useBackupAccess } from '../api/queries';
import { useAuthMe } from '../auth';
import { Wordmark } from '../components/Wordmark';
import {
  customCombo,
  customComboId,
  customTileLabel,
  listCustomFonts,
  loadCustomFaces,
  type CustomFont,
} from '../styles/custom-fonts';
import {
  FONT_COMBOS,
  applyFontCombo,
  loadAllFontCombos,
  resolveFontCombo,
  type FontCombo,
} from '../styles/fonts';
import {
  preferencesQueryKey,
  usePreferences,
  isDarkTheme,
  THEME_IDS,
  useTheme,
  type PreferencesResponse,
} from '../theme';
import { landingTarget } from './LoginPage';
import { ErrorNote } from './shared';

/**
 * Settings area `/settings/*` (cards U8/U9, Themes.dc.html + Fonts.dc.html +
 * the settings menu of Tenants.dc.html): a 240 px menu on `--side` plus one
 * page per menu item. The personal group is visible to everyone; MANDANT is
 * for tenant admins, INSTANZ for instance admins. Menu items whose page
 * does not exist yet (account — cards U10-U12) link to routes that render
 * nothing; there are intentionally no placeholder pages. Card E1 filled
 * «Language» (pages/settings-language) and «API tokens» (pages/settings-tokens),
 * card E2 filled «My account» (pages/settings-account).
 */

interface MenuEntry {
  to: string;
  /** i18n key suffix in the `settings` namespace. */
  key: string;
}

const PERSONAL_ENTRIES: MenuEntry[] = [
  { to: '/settings/account', key: 'accountNav' },
  { to: '/settings/appearance', key: 'appearance' },
  { to: '/settings/fonts', key: 'fonts' },
  { to: '/settings/language', key: 'languageNav' },
  { to: '/settings/mcp', key: 'mcpAndApi' },
];

const TENANT_ENTRIES: MenuEntry[] = [
  { to: '/settings/users', key: 'users' },
  { to: '/settings/defaults', key: 'tenantDefaults' },
];

const INSTANCE_ENTRIES: MenuEntry[] = [{ to: '/settings/tenants', key: 'tenants' }];

/** Card F6: the MONIKI group is the last menu group and, unlike MANDANT and
 * INSTANZ, is visible to every signed-in user (docs/spec/01 "About"). */
const MONIKI_ENTRIES: MenuEntry[] = [{ to: '/settings/about', key: 'aboutNav' }];

/** Card BR3 (spec 11 section 11): the «Backup» entry sits in the tenant
 * group but is gated by `backup.access`, not by the tenant role — it is
 * visible to anyone who is admin on at least one scope (a single book
 * counts). */
const BACKUP_ENTRY: MenuEntry = { to: '/settings/backup', key: 'backup' };

/** Card V6 (spec 13): «Vaults» closes the tenant group after Backup and, unlike
 * Backup, is gated by the tenant role alone — the page manages the tenant's
 * vaults, which only a tenant admin may do. */
const VAULTS_ENTRY: MenuEntry = { to: '/settings/vaults', key: 'vaultsNav' };

// i18n-keys: settings:accountNav settings:appearance settings:fonts settings:languageNav settings:mcpAndApi settings:users settings:tenantDefaults settings:tenants settings:backup settings:aboutNav settings:groupMoniki settings:groupDark settings:groupLight settings:vaultsNav settings:themeName.moniki settings:themeName.fjord settings:themeName.mitternacht settings:themeName.kupfer settings:themeName.monikihell settings:themeName.salbei settings:themeName.sand settings:themeName.lavendel settings:fontName.moniki settings:fontName.klassisch settings:fontName.editorial settings:fontName.source settings:fontName.buch settings:fontName.zeitung settings:fontName.kraeftig settings:fontName.plakativ settings:fontName.feierlich settings:fontName.technisch settings:fontLabel.moniki settings:fontLabel.klassisch settings:fontLabel.editorial settings:fontLabel.source settings:fontLabel.buch settings:fontLabel.zeitung settings:fontLabel.kraeftig settings:fontLabel.plakativ settings:fontLabel.feierlich settings:fontLabel.technisch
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
  // Card BR3: the «Backup» entry appears for admins of at least one scope,
  // which is broader than "tenant admin" — the probe answers precisely
  // that, so the menu and the picker can never disagree with the gate.
  const backupAccess = useBackupAccess();
  const canBackup =
    backupAccess.data !== undefined &&
    (backupAccess.data.instance ||
      backupAccess.data.tenant ||
      backupAccess.data.nodes.length > 0 ||
      // Card V11: vault admins see the entry for their own vault alone.
      (backupAccess.data.vaults?.length ?? 0) > 0);
  return (
    <nav className="settings-nav" aria-label={t('settings:navLabel')}>
      {PERSONAL_ENTRIES.map((entry) => (
        <MenuLink key={entry.key} entry={entry} />
      ))}
      {(isTenantAdmin || canBackup) && (
        <>
          <p className="settings-nav__group">{t('settings:groupTenant')}</p>
          {isTenantAdmin &&
            TENANT_ENTRIES.map((entry) => <MenuLink key={entry.key} entry={entry} />)}
          {canBackup && <MenuLink entry={BACKUP_ENTRY} />}
          {isTenantAdmin && <MenuLink entry={VAULTS_ENTRY} />}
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
      <p className="settings-nav__group">{t('settings:groupMoniki')}</p>
      {MONIKI_ENTRIES.map((entry) => (
        <MenuLink key={entry.key} entry={entry} />
      ))}
    </nav>
  );
}

/** Shell of every settings page (Themes.dc.html): 56 px header with the
 * wordmark and the muted "/ Settings" context, then the menu column plus the
 * content area; below the wrap point the menu moves under the content. The
 * Fonts screen gives its content column its own measures (720 px basis,
 * 36/48/56 padding, 28 px gap — `.settings-main--fonts`); the Users screen
 * shares the basis but keeps a tighter 24 px gap (`.settings-main--users`).
 * Card B2: the wordmark is the way out of the settings — it links to the
 * home page, the same target a login lands on (spec 10 §8). */
export function SettingsLayout() {
  const { t } = useTranslation();
  const location = useLocation();
  const me = useAuthMe();
  const isFontsPage = location.pathname === '/settings/fonts';
  const isUsersPage = location.pathname === '/settings/users';
  const isAboutPage = location.pathname === '/settings/about';
  const isMcpPage = location.pathname === '/settings/mcp';
  // Card V6: the Vaults screen asks for the same content box as About and MCP
  // (basis 560 px, 36/48/56 padding, 28 px gap) and joins that modifier.
  const isVaultsPage = location.pathname === '/settings/vaults';
  const mainModifier = isFontsPage
    ? ' settings-main--fonts'
    : isUsersPage
      ? ' settings-main--users'
      : isAboutPage || isMcpPage || isVaultsPage
        ? ' settings-main--about'
        : '';
  // Under RequireAuth `me.data` is present; the unlinked wordmark is only
  // the render-before-redirect fallback.
  const homeTarget = me.data !== undefined ? landingTarget(me.data, null) : null;
  return (
    <div className="settings-shell">
      <header className="settings-header">
        {homeTarget !== null ? (
          <Link to={homeTarget} className="settings-header__home">
            <Wordmark size="header" />
          </Link>
        ) : (
          <Wordmark size="header" />
        )}
        <span className="settings-header__context">/ {t('settings:title')}</span>
      </header>
      <div className="settings-body">
        <SettingsMenu />
        <main className={`settings-main${mainModifier}`}>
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
 * tiles each with the mini preview and a 2 px accent ring when selected.
 * Card E2 reuses it on the account page; `selected` may be undefined while
 * the user has no personal choice yet. */
export function ThemePicker({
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

/** Heading styles of one combination as inline styles (the mockup of
 * Fonts.dc.html also sets the family per element — here the value comes
 * from the registry, not from a fixed class). */
function comboHeadingStyle(combo: FontCombo): CSSProperties {
  return {
    fontFamily: combo.headingFamily,
    fontWeight: combo.headingWeight,
    textTransform: combo.uppercaseHeadings ? 'uppercase' : 'none',
  };
}

function comboBodyStyle(combo: FontCombo): CSSProperties {
  return { fontFamily: combo.bodyFamily };
}

/** One combination tile of Fonts.dc.html: specimen "Aa" in the heading
 * font, sample line in the body font, name and family label; the selected
 * tile gets the 2 px accent ring via `aria-pressed`. `Aa` is a type
 * specimen glyph pair, not UI copy (rule e applies to the texts around it).
 * Custom combinations (card U10) carry no localized name/label keys — the
 * caller passes the stored name and source-family label instead. */
function FontTile({
  combo,
  pressed,
  onPick,
  displayName,
  displayLabel,
}: {
  combo: FontCombo;
  pressed: boolean;
  onPick: (id: FontComboId) => void;
  displayName?: string;
  displayLabel?: string;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      aria-pressed={pressed}
      className="font-tile"
      onClick={() => onPick(combo.id)}
    >
      <span className="font-tile__aa" style={comboHeadingStyle(combo)}>
        Aa
      </span>
      <span className="font-tile__sample" style={comboBodyStyle(combo)}>
        {t('settings:fontSample')}
      </span>
      <span className="font-tile__name">{displayName ?? t(`settings:fontName.${combo.id}`)}</span>
      <span className="font-tile__label">
        {displayLabel ?? t(`settings:fontLabel.${combo.id}`)}
      </span>
    </button>
  );
}

/** The combination tiles (Fonts.dc.html grid): the ten built-ins plus the
 * custom combinations of card U10 when the caller passes them. The
 * thumbnails paint the real faces, so the picker preloads all combinations —
 * allowed by the card while the page is open (app-wide, only the active one
 * loads). The stored value is a validated string (it may hold a custom id). */
function FontPicker({
  selected,
  onPick,
  customFonts = [],
}: {
  selected: string | undefined;
  onPick: (id: FontComboId) => void;
  customFonts?: readonly CustomFont[];
}) {
  useEffect(() => {
    void loadAllFontCombos();
  }, []);
  useEffect(() => {
    for (const font of customFonts) {
      void loadCustomFaces(font.id);
    }
  }, [customFonts]);
  return (
    <div className="fonts-grid">
      {FONT_COMBOS.map((combo) => (
        <FontTile key={combo.id} combo={combo} pressed={selected === combo.id} onPick={onPick} />
      ))}
      {customFonts.map((font) => (
        <FontTile
          key={font.id}
          combo={customCombo(font)}
          pressed={selected === customComboId(font)}
          onPick={onPick}
          displayName={font.name}
          displayLabel={customTileLabel(font)}
        />
      ))}
    </div>
  );
}

/** The three upload rows of the upload card (Fonts.dc.html). */
const UPLOAD_ROLES = ['heading', 'body', 'code'] as const;
type UploadRole = (typeof UPLOAD_ROLES)[number];

/**
 * "Eigene Kombination" (Fonts.dc.html lower section, card U10): two cards.
 * The upload card sends the chosen files with the rights confirmation to
 * `fonts.upload` (the checkbox is the only way to state the embedding
 * rights — the upload button appears once files are chosen and stays
 * disabled until it is ticked). The Google card posts the two family names
 * to `fonts.importGoogle`; the server fetches and stores everything, the
 * browser never contacts Google Fonts. A successful call invalidates the
 * font list, so the new combination appears as an extra tile above.
 */
function CustomCombinationSection({ onCreated }: { onCreated: () => void }) {
  const { t } = useTranslation();
  const [files, setFiles] = useState<Partial<Record<UploadRole, File>>>({});
  const [rightsConfirmed, setRightsConfirmed] = useState(false);
  const [headingFamily, setHeadingFamily] = useState('');
  const [bodyFamily, setBodyFamily] = useState('');

  const upload = useMutation({
    mutationFn: async () => {
      const form = new FormData();
      form.append('heading', files.heading as File);
      form.append('body', files.body as File);
      if (files.code !== undefined) {
        form.append('code', files.code);
      }
      form.append('rightsConfirmed', 'true');
      return apiUpload<CustomFont>('/api/fonts', form);
    },
    onSuccess: () => {
      setFiles({});
      setRightsConfirmed(false);
      onCreated();
    },
  });
  const importGoogle = useMutation({
    mutationFn: () =>
      api<CustomFont>('/api/fonts/google', {
        method: 'POST',
        body: { headingFamily: headingFamily.trim(), bodyFamily: bodyFamily.trim() },
      }),
    onSuccess: () => onCreated(),
  });

  const roleLabel: Record<UploadRole, string> = {
    heading: t('settings:fontRoleHeading'),
    body: t('settings:fontRoleBody'),
    code: t('settings:fontRoleCode'),
  };
  const roleHint: Record<UploadRole, string> = {
    heading: t('settings:customHintFormats'),
    body: t('settings:customHintBody'),
    code: t('settings:customHintCode'),
  };
  const filesChosen = files.heading !== undefined || files.body !== undefined;
  const googleReady =
    headingFamily.trim() !== '' && bodyFamily.trim() !== '' && !importGoogle.isPending;
  return (
    <section className="fonts-custom">
      <h2 className="settings-section__label">{t('settings:customSection')}</h2>
      {upload.isError && <ErrorNote error={upload.error} />}
      {importGoogle.isError && <ErrorNote error={importGoogle.error} />}
      <div className="fonts-custom__cards">
        <div className="fonts-custom-card">
          <span className="fonts-custom-card__title">{t('settings:customUpload')}</span>
          <div className="fonts-custom-rows">
            {UPLOAD_ROLES.map((role) => (
              <div className="fonts-custom-row" key={role}>
                <span className="fonts-custom-row__label">{roleLabel[role]}</span>
                <label className="font-file-button">
                  <input
                    type="file"
                    accept=".woff2,.woff,.ttf"
                    onChange={(event) =>
                      setFiles((previous) => ({
                        ...previous,
                        [role]:
                          event.target.files?.[0] === undefined
                            ? undefined
                            : (event.target.files[0] as File),
                      }))
                    }
                  />
                  <span>{files[role]?.name ?? t('settings:customChooseFile')}</span>
                </label>
                <span className="fonts-custom-row__hint">{roleHint[role]}</span>
              </div>
            ))}
          </div>
          <label className="fonts-custom-rights">
            <input
              type="checkbox"
              checked={rightsConfirmed}
              onChange={(event) => setRightsConfirmed(event.target.checked)}
            />
            {t('settings:customRights')}
          </label>
          {filesChosen && (
            <button
              type="button"
              className="fonts-custom-submit"
              disabled={
                upload.isPending ||
                files.heading === undefined ||
                files.body === undefined ||
                !rightsConfirmed
              }
              onClick={() => upload.mutate()}
            >
              {t('settings:customUploadAction')}
            </button>
          )}
        </div>
        <div className="fonts-custom-card">
          <span className="fonts-custom-card__title">{t('settings:customGoogle')}</span>
          <label className="fonts-custom-field">
            <span className="fonts-custom-field__label">{roleLabel.heading}</span>
            <input
              type="text"
              value={headingFamily}
              placeholder="Fraunces"
              onChange={(event) => setHeadingFamily(event.target.value)}
            />
          </label>
          <label className="fonts-custom-field">
            <span className="fonts-custom-field__label">{roleLabel.body}</span>
            <input
              type="text"
              value={bodyFamily}
              placeholder="Work Sans"
              onChange={(event) => setBodyFamily(event.target.value)}
            />
          </label>
          <div className="fonts-custom-action">
            <button
              type="button"
              className="fonts-custom-primary"
              disabled={!googleReady}
              onClick={() => importGoogle.mutate()}
            >
              {t('settings:customLoadSave')}
            </button>
            <span className="fonts-custom-action__hint">{t('settings:customGoogleHint')}</span>
          </div>
        </div>
      </div>
    </section>
  );
}

/** Page "Fonts" (Fonts.dc.html): tile grid plus preview card plus the
 * "Eigene Kombination" section (card U10). A click applies the combination
 * app-wide immediately (CSS variables on `<html>` + its faces) and saves
 * `fontCombo` through `preferences.update`; the PUT answer replaces the
 * preferences cache, so `FontSync` and the pressed tile follow the server
 * value from then on. */
export function FontsPage() {
  const { t } = useTranslation();
  const me = useAuthMe();
  const queryClient = useQueryClient();
  const queryKey = preferencesQueryKey(me.data?.tenant?.key ?? null);
  const preferences = usePreferences(me.data !== undefined);
  const customFontsKey = ['custom-fonts', me.data?.tenant?.key ?? null] as const;
  const customFonts = useQuery({
    queryKey: customFontsKey,
    queryFn: listCustomFonts,
    enabled: me.data !== undefined,
    retry: false,
  });
  const update = useMutation({
    mutationFn: (id: FontComboId) =>
      api<PreferencesResponse>('/api/me/preferences', {
        method: 'PUT',
        body: { fontCombo: id },
      }),
    // The PUT answer carries the merged effective set — apply it directly.
    onSuccess: (response) => queryClient.setQueryData(queryKey, response),
  });

  const saved = preferences.data?.effective.fontCombo;
  const selected = update.isPending ? update.variables : saved;
  const fonts = customFonts.data ?? [];
  const currentCustom =
    selected === undefined ? undefined : fonts.find((font) => customComboId(font) === selected);
  const current =
    currentCustom === undefined ? resolveFontCombo(selected) : customCombo(currentCustom);
  return (
    <>
      <div className="settings-page-title">
        <h1>{t('settings:fonts')}</h1>
        <p>{t('settings:fontsSub')}</p>
      </div>
      {preferences.isError && <ErrorNote error={preferences.error} />}
      {update.isError && <ErrorNote error={update.error} />}
      <div className="fonts-layout">
        <FontPicker
          selected={selected}
          customFonts={fonts}
          onPick={(id) => {
            const custom = fonts.find((font) => customComboId(font) === id);
            if (custom !== undefined) {
              // Faces first, then the variables — the tile picture and the
              // app picture must not diverge while the CSS is in flight.
              const combo = customCombo(custom);
              void combo.load().then(() => applyFontCombo(combo.id, [combo]));
            } else {
              applyFontCombo(id);
            }
            update.mutate(id);
          }}
        />
        <aside className="font-preview" aria-label={t('settings:fontPreviewAria')}>
          <p className="settings-section__label">
            {t('settings:fontPreview', {
              name: currentCustom?.name ?? t(`settings:fontName.${current.id}`),
            })}
          </p>
          <h2 style={comboHeadingStyle(current)}>{t('settings:fontSpecimenHeading')}</h2>
          <h3 style={comboHeadingStyle(current)}>{t('settings:fontSpecimenSub')}</h3>
          <p className="font-preview__text" style={comboBodyStyle(current)}>
            {t('settings:fontSpecimenBody')}
          </p>
          {/* Neutral specimen (card E3): heading, subheading, paragraph,
              list, table and inline code — no product, company or
              technology names in any language. */}
          <ul
            className="font-preview__list"
            data-testid="font-preview-list"
            style={comboBodyStyle(current)}
          >
            <li>{t('settings:fontSpecimenList1')}</li>
            <li>{t('settings:fontSpecimenList2')}</li>
            <li>{t('settings:fontSpecimenList3')}</li>
          </ul>
          <table
            className="font-preview__table"
            data-testid="font-preview-table"
            style={comboBodyStyle(current)}
          >
            <thead>
              <tr>
                <th>{t('settings:fontSpecimenTableHeadA')}</th>
                <th>{t('settings:fontSpecimenTableHeadB')}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>{t('settings:fontSpecimenRow1A')}</td>
                <td>{t('settings:fontSpecimenRow1B')}</td>
              </tr>
              <tr>
                <td>{t('settings:fontSpecimenRow2A')}</td>
                <td>{t('settings:fontSpecimenRow2B')}</td>
              </tr>
            </tbody>
          </table>
          <p
            className="font-preview__text"
            data-testid="font-preview-code-line"
            style={comboBodyStyle(current)}
          >
            {t('settings:fontSpecimenCodeLine')
              .split('[[code]]')
              .map((part, index) => (
                <span key={index}>
                  {index > 0 && (
                    <code className="font-preview__code">{t('settings:fontSpecimenCode')}</code>
                  )}
                  {part}
                </span>
              ))}
          </p>
        </aside>
      </div>
      <CustomCombinationSection
        onCreated={() => {
          void queryClient.invalidateQueries({ queryKey: customFontsKey });
        }}
      />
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

/** Page "Default theme and font" (tenant admins): the same theme and font
 * pickers writing the tenant defaults through tenantSettings. */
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
    mutationFn: (patch: { defaultTheme?: ThemeId; defaultFontCombo?: FontComboId }) =>
      api<TenantSettingsResponse>('/api/tenant/settings', { method: 'PUT', body: patch }),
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
        onPick={(theme) => update.mutate({ defaultTheme: theme })}
      />
      {/* The tenant default is only a fallback for users without a personal
          choice — choosing it never repaints the admin's own page (same
          semantics as the theme picker above). */}
      <section className="fonts-section">
        <h2 className="settings-section__label">{t('settings:fontSection')}</h2>
        <FontPicker
          selected={settings.data?.settings.defaultFontCombo}
          onPick={(id) => update.mutate({ defaultFontCombo: id })}
        />
      </section>
    </>
  );
}
