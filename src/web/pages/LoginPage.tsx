import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, useNavigate, useSearchParams } from 'react-router';
import { api, ApiError } from '../api/client';
import { meQueryKey, useAuthMe, type AuthUser } from '../auth';
import { Footer } from '../components/Footer';
import { IconCheck } from '../components/icons';
import { Wordmark } from '../components/Wordmark';

/** Where a signed-in user belongs: a safe ?next= target, else the tenant
 * home, else the tenant picker when the session has no tenant selected yet. */
export function landingTarget(auth: AuthUser, next: string | null): string {
  if (next !== null && isSafeReturnTo(next)) {
    return next;
  }
  return auth.tenant !== null ? `/t/${auth.tenant.key}` : '/select-tenant';
}

/** Same-origin guard for return targets (card 15b): only a single leading
 * slash counts — `//host` is protocol-relative and a backslash resolves the
 * same way in browsers. `/` and `/login` are rejected too because they would
 * bounce through this very redirect forever. */
export function isSafeReturnTo(target: string): boolean {
  if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\')) {
    return false;
  }
  const pathname = target.split(/[?#]/)[0] ?? '/';
  return pathname !== '/' && pathname !== '/login';
}

export function LoginPage() {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const next = searchParams.get('next');
  const me = useAuthMe();
  const queryClient = useQueryClient();

  const login = useMutation({
    mutationFn: () =>
      api<AuthUser>('/api/auth/login', { method: 'POST', body: { email, password } }),
    onSuccess: (auth) => {
      queryClient.setQueryData(meQueryKey, auth);
      navigate(landingTarget(auth, next), { replace: true });
    },
    onError: (error) => {
      setErrorMessage(error instanceof ApiError ? error.message : t('errors:internal'));
    },
  });

  // Already signed in: skip the form.
  if (me.data !== undefined) {
    return <LandingRedirect auth={me.data} next={next} />;
  }

  return (
    <main className="login">
      <aside className="login-brand">
        <Wordmark size="login" />
        <div className="login-brand__pitch">
          <h1>{t('auth:headline')}</h1>
          <p>{t('auth:intro')}</p>
          <ul className="login-brand__points">
            <li>
              <IconCheck />
              {t('auth:pointRealtime')}
            </li>
            <li>
              <IconCheck />
              {t('auth:pointVersions')}
            </li>
            <li>
              <IconCheck />
              {t('auth:pointHosting')}
            </li>
          </ul>
        </div>
        <Footer />
      </aside>
      <section className="login-form-area">
        <form
          className="card"
          onSubmit={(event) => {
            event.preventDefault();
            setErrorMessage(null);
            login.mutate();
          }}
        >
          <div className="login-form__head">
            <h2>{t('auth:signIn')}</h2>
            <p>{t('auth:subline')}</p>
          </div>
          <div className="login-field">
            <label htmlFor="login-email">{t('auth:emailLabel')}</label>
            <input
              id="login-email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
            />
          </div>
          <div className="login-field">
            <label htmlFor="login-password">{t('auth:passwordLabel')}</label>
            <input
              id="login-password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
          </div>
          {/* The pre-checked stay-signed-in choice is part of the approved
           * screen (Login.dc.html); the server session lifetime is fixed
           * (docs/spec/03), so the form does not transmit a flag for it. */}
          <label className="login-remember">
            <input type="checkbox" defaultChecked />
            {t('auth:rememberMe')}
          </label>
          {errorMessage !== null && <p role="alert">{errorMessage}</p>}
          <button type="submit" disabled={login.isPending}>
            {t('auth:signIn')}
          </button>
          <p className="login-hint">{t('auth:noAccount')}</p>
        </form>
      </section>
    </main>
  );
}

function LandingRedirect({ auth, next }: { auth: AuthUser; next: string | null }) {
  return <Navigate to={landingTarget(auth, next)} replace />;
}
