import { useTranslation } from 'react-i18next';
import { useEffect, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { useAuthMe } from './auth';
import { applyLanguage } from './i18n';
import { ToastProvider } from './components/toast';
import { LoginPage } from './pages/LoginPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { SelectTenantPage } from './pages/SelectTenantPage';
import { TenantPage } from './pages/TenantPage';
import { NewOrganizationPage, OrganizationPage, TenantRootPage } from './pages/organization';
import { ProjectPage } from './pages/project';
import { BookPage, ChapterPage } from './pages/book';
import { PageView } from './pages/page-view';

/**
 * Keeps the UI language in sync with spec 07: the user locale from
 * `auth.me`, else the browser language, else English. Mounted once above all
 * routes, so the login page is already translated for anonymous visitors.
 */
function LanguageSync() {
  const me = useAuthMe();
  useEffect(() => {
    void applyLanguage(me.data?.user.locale);
  }, [me.data]);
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

/** Route table without a router — tests drive it through MemoryRouter. */
export function AppRoutes() {
  return (
    <ToastProvider>
      <LanguageSync />
      <Routes>
        <Route path="/login" element={<LoginPage />} />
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
          <Route path="new-org" element={<NewOrganizationPage />} />
          <Route path="o/:orgKey" element={<OrganizationPage />} />
          <Route path="o/:orgKey/p/:projectKey" element={<ProjectPage />} />
          <Route path="b/:bookId" element={<BookPage />} />
          <Route path="c/:chapterId" element={<ChapterPage />} />
          <Route path="page/:pageParam" element={<PageView />} />
        </Route>
        <Route path="*" element={<NotFoundPage />} />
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
