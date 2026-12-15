import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router';
import { api, ApiError } from '../api/client';
import { meQueryKey, type AuthUser } from '../auth';
import { Footer } from '../components/Footer';
import { IconCheck } from '../components/icons';
import { Wordmark } from '../components/Wordmark';
import { landingTarget } from './LoginPage';

/**
 * Accept page for one-time invitation links (card U11). Same layout as the
 * login page (Login.dc.html: brand panel left, form card right); the form
 * carries title «Accept invitation», the fields Name, Password, Confirm
 * password and the primary button «Create account». An invalid, expired or
 * used token answers through the server error envelope and shows as the same
 * danger chip a failed sign-in uses — no separate layout.
 */
export function InvitePage() {
  const { t } = useTranslation();
  const { token } = useParams<{ token: string }>();
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const accept = useMutation({
    mutationFn: () =>
      api<AuthUser>('/api/invitations/accept', {
        method: 'POST',
        body: { token, name, password },
      }),
    onSuccess: (auth) => {
      queryClient.setQueryData(meQueryKey, auth);
      navigate(landingTarget(auth, null), { replace: true });
    },
    onError: (error) => {
      setErrorMessage(error instanceof ApiError ? error.message : t('errors:internal'));
    },
  });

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
            if (password !== confirm) {
              // Checked here rather than by the server: the second field is
              // only a typing aid and never leaves the browser.
              setErrorMessage(t('auth:passwordsDoNotMatch'));
              return;
            }
            accept.mutate();
          }}
        >
          <div className="login-form__head">
            <h2>{t('auth:acceptTitle')}</h2>
            <p>{t('auth:acceptSubline')}</p>
          </div>
          <div className="login-field">
            <label htmlFor="invite-name">{t('auth:nameLabel')}</label>
            <input
              id="invite-name"
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </div>
          <div className="login-field">
            <label htmlFor="invite-password">{t('auth:passwordLabel')}</label>
            <input
              id="invite-password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              minLength={12}
              required
            />
          </div>
          <div className="login-field">
            <label htmlFor="invite-confirm">{t('auth:repeatPasswordLabel')}</label>
            <input
              id="invite-confirm"
              type="password"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              minLength={12}
              required
            />
          </div>
          {errorMessage !== null && <p role="alert">{errorMessage}</p>}
          <button type="submit" disabled={accept.isPending}>
            {t('auth:createAccount')}
          </button>
        </form>
      </section>
    </main>
  );
}
