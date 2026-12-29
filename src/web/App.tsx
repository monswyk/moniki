import { useTranslation } from 'react-i18next';
import { useEffect, type ReactNode } from 'react';
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useSearchParams,
} from 'react-router';
import { useAuthMe } from './auth';
import { applyLanguage, loadAddonLocaleResources } from './i18n';
import { ToastProvider } from './components/toast';
import { landingTarget, LoginPage } from './pages/LoginPage';
import { HelpPage } from './pages/help';
import { InvitePage } from './pages/InvitePage';
import { NotFoundPage } from './pages/NotFoundPage';
import { SelectTenantPage } from './pages/SelectTenantPage';
import { TenantPage } from './pages/TenantPage';
import { SpacePage, TenantRootPage } from './pages/space';
import { ProjectPage } from './pages/project';
import { BookPage, ChapterPage } from './pages/book';
import { PageView } from './pages/page-view';
import { VaultFilePage } from './pages/vault-file';
import { AppearancePage, FontsPage, SettingsLayout, TenantDefaultsPage } from './pages/settings';
import { AccountPage } from './pages/settings-account';
import { AboutPage } from './pages/settings-about';
import { LanguagePage } from './pages/settings-language';
import { McpPage } from './pages/settings-mcp';
import { BackupPage } from './pages/backup';
import { VaultsPage } from './pages/vaults';
import { TenantsPage } from './pages/tenants';
import { UsersPage } from './pages/users';
import { applyFontCombo } from './styles/fonts';
import {
  customCombo,
  customComboId,
  isCustomComboId,
  listCustomFonts,
} from './styles/custom-fonts';
import { usePreferences } from './theme';

/**
 * Keeps the UI language in sync with spec 07 (extended by card E1): the user
 * locale from `auth.me`, else the instance default set by an admin, else the
 * browser language, else English. Mounted once above all routes, so the login
 * page is already translated for anonymous visitors. The enabled add-on pack
 * resources are fetched once (GET /api/locales) before the first language
 * switch matters; a failure silently keeps English (fallback).
 */
function LanguageSync() {
  const me = useAuthMe();
  useEffect(() => {
    void loadAddonLocaleResources();
  }, []);
  useEffect(() => {
    void applyLanguage(me.data?.user.locale ?? undefined, me.data?.instanceUiLanguage);
  }, [me.data]);
  return null;
}

/**
 * Keeps the font combination in sync (cards U9/U10/E3): the effective
 * `fontCombo` gets its four `--content-*` CSS variables on `<html>` (page
 * content scope only — the UI stays Inter) and loads exactly its
 * own @font-face CSS — never the CSS of the other combinations (only the
 * font picker preloads all ten, and only while it is open). A stored
 * `custom:<id>` resolves through `fonts.list`; if the combination is gone
 * (deleted meanwhile) or the list cannot be fetched, the tokens.css default
 * picture stays — the same fallback as any unknown id. Anonymous visitors
 * keep the `moniki` defaults of tokens.css (Inter, loaded in main.tsx).
 */
function FontSync() {
  const me = useAuthMe();
  const preferences = usePreferences(me.data !== undefined);
  const fontCombo = preferences.data?.effective.fontCombo;
  useEffect(() => {
    if (fontCombo === undefined) {
      return;
    }
    if (!isCustomComboId(fontCombo)) {
      applyFontCombo(fontCombo);
      return;
    }
    let cancelled = false;
    void listCustomFonts()
      .then((fonts) => {
        const font = fonts.find((candidate) => customComboId(candidate) === fontCombo);
        if (font === undefined || cancelled) {
          return;
        }
        const combo = customCombo(font);
        void combo.load().then(() => {
          if (!cancelled) {
            applyFontCombo(combo.id, [combo]);
          }
        });
      })
      .catch(() => {
        // No list answer -> the default picture remains (unknown id rule).
      });
    return () => {
      cancelled = true;
    };
  }, [fontCombo]);
  return null;
}

/**
 * Route guard: anonymous → /login?next=<original>; signed in with several
 * tenants and none selected → /select-tenant (docs/spec/03).
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const location = useLocation();
  const me = useAuthMe();

  if (me.isPending) {
    return <p>{t('common:loading')}</p>;
  }
  if (me.isError || me.data === undefined) {
    const next = encodeURIComponent(`${location.pathname}${location.search}`);
    return <Navigate to={`/login?next=${next}`} replace />;
  }
  if (
    me.data.tenant === null &&
    me.data.tenants.length > 1 &&
    location.pathname !== '/select-tenant'
  ) {
    return <Navigate to="/select-tenant" replace />;
  }
  return <>{children}</>;
}

/**
 * Route `/` (card 15b): it never renders the 404 page. Anonymous → /login
 * carrying an optional ?next= return target; signed in → the start page,
 * which is the tenant overview (docs/spec/09 names none) or the tenant
 * picker when several tenants exist and none is selected.
 */
function RootRedirect() {
  const { t } = useTranslation();
  const me = useAuthMe();
  const [searchParams] = useSearchParams();
  const next = searchParams.get('next');

  if (me.isPending) {
    return <p>{t('common:loading')}</p>;
  }
  if (me.isError || me.data === undefined) {
    const target = next === null ? '/login' : `/login?next=${encodeURIComponent(next)}`;
    return <Navigate to={target} replace />;
  }
  return <Navigate to={landingTarget(me.data, next)} replace />;
}

/**
 * Unknown paths never show the 404 page to anonymous visitors (card 15b):
 * they get the same login redirect with ?next= that the protected routes
 * apply, so a mistyped deep link still lands on the sign-in form. The 404
 * page stays reserved for genuinely unknown paths of signed-in users.
 */
function NotFoundOrLogin() {
  const { t } = useTranslation();
  const location = useLocation();
  const me = useAuthMe();

  if (me.isPending) {
    return <p>{t('common:loading')}</p>;
  }
  if (me.isError || me.data === undefined) {
    const next = encodeURIComponent(`${location.pathname}${location.search}`);
    return <Navigate to={`/login?next=${next}`} replace />;
  }
  return <NotFoundPage />;
}

/**
 * Card E4: the `?` shortcut opens the help. Active on every signed-in
 * route (the settings and help shells have no top bar of their own);
 * typing `?` inside inputs, textareas and editor content stays untouched.
 */
function HelpShortcut() {
  const navigate = useNavigate();
  const me = useAuthMe();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== '?' || event.metaKey || event.ctrlKey) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (me.data === undefined) {
        return;
      }
      event.preventDefault();
      navigate('/help');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [navigate, me.data]);

  return null;
}

/** Route table without a router — tests drive it through MemoryRouter. */
export function AppRoutes() {
  return (
    <ToastProvider>
      <LanguageSync />
      <FontSync />
      <HelpShortcut />
      <Routes>
        <Route path="/" element={<RootRedirect />} />
        <Route path="/login" element={<LoginPage />} />
        {/* One-time invitation links (card U11): public, no auth guard. */}
        <Route path="/invite/:token" element={<InvitePage />} />
        <Route
          path="/select-tenant"
          element={
            <RequireAuth>
              <SelectTenantPage />
            </RequireAuth>
          }
        />
        <Route
          path="/t/:tenantKey"
          element={
            <RequireAuth>
              <TenantPage />
            </RequireAuth>
          }
        >
          <Route index element={<TenantRootPage />} />
          <Route path="s/:spaceKey" element={<SpacePage />} />
          <Route path="s/:spaceKey/p/:projectKey" element={<ProjectPage />} />
          <Route path="b/:bookId" element={<BookPage />} />
          <Route path="c/:chapterId" element={<ChapterPage />} />
          <Route path="page/:pageParam" element={<PageView />} />
          <Route path="v/:vaultId/:nodeId" element={<VaultFilePage />} />
        </Route>
        <Route
          path="/settings"
          element={
            <RequireAuth>
              <SettingsLayout />
            </RequireAuth>
          }
        >
          <Route index element={<Navigate to="/settings/appearance" replace />} />
          <Route path="account" element={<AccountPage />} />
          <Route path="appearance" element={<AppearancePage />} />
          <Route path="fonts" element={<FontsPage />} />
          {/* Card F7: the tokens page became "MCP and API"; the old address
              redirects so About's manage-access link and old bookmarks land. */}
          <Route path="tokens" element={<Navigate to="/settings/mcp" replace />} />
          <Route path="mcp" element={<McpPage />} />
          <Route path="language" element={<LanguagePage />} />
          <Route path="about" element={<AboutPage />} />
          <Route path="defaults" element={<TenantDefaultsPage />} />
          <Route path="users" element={<UsersPage />} />
          <Route path="tenants" element={<TenantsPage />} />
          <Route path="backup" element={<BackupPage />} />
          {/* Card V6: Settings > Vaults (spec 13 §1) — tenant administration. */}
          <Route path="vaults" element={<VaultsPage />} />
          {/* Unknown settings paths render nothing — the menu links to no
              page that is not routed here. */}
          <Route path="*" element={<></>} />
        </Route>
        <Route
          path="/help"
          element={
            <RequireAuth>
              <HelpPage />
            </RequireAuth>
          }
        />
        <Route path="*" element={<NotFoundOrLogin />} />
      </Routes>
    </ToastProvider>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}
