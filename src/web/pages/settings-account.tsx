import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Link } from 'react-router';
import { useState } from 'react';
import { ApiError, api } from '../api/client';
import { meQueryKey, useAuthMe } from '../auth';
import { FormDialog, TextField } from '../components/Dialog';
import { useToast } from '../components/toast';
import { useTheme } from '../theme';
import { ThemePicker } from './settings';
import { LoadingNote } from './shared';
import '../styles/settings-extra.css';

/**
 * Page «My account» `/settings/account` (card E2): the user manages their
 * own identity — display name and e-mail are saved on the fly (commit on
 * blur/Enter), the interface language and the theme follow "personal choice
 * over instance default" and reset back to it, the password changes in its
 * own small dialog, and the own active sessions can be signed out from
 * here. Errors surface as i18n toasts; nothing is ever a big form with one
 * save button. The password section is always visible: every account has a
 * password hash (spec 03 knows no external provider yet), so the "hide for
 * external identities" rule has no case to apply to.
 */

// i18n-keys: settings:account.title settings:account.subtitle settings:account.name settings:account.email settings:account.nameSaved settings:account.emailSaved settings:account.emailTaken settings:account.avatarAria settings:account.languageTitle settings:account.languageDefault settings:account.languageDefaultNone settings:account.languageSaved settings:account.themeTitle settings:account.themeHint settings:account.themeReset settings:account.themeResetDone settings:account.passwordTitle settings:account.passwordHintText settings:account.passwordButton settings:account.password.title settings:account.password.current settings:account.password.next settings:account.password.repeat settings:account.password.policy settings:account.password.mismatch settings:account.password.changed settings:account.sessionsTitle settings:account.sessionsTenant settings:account.sessionsCreated settings:account.sessionsActivity settings:account.sessionsExpires settings:account.sessionsCurrent settings:account.sessionsSignOut settings:account.sessionsSignedOutOne settings:account.sessionsSignedOutOther settings:account.tokensHint settings:account.tokensLink errors:validation auth:passwordMismatch errors:network

interface AccountUpdateResponse {
  id: string;
  email: string;
  name: string;
  locale: string | null;
}

interface LanguageRow {
  code: string;
  name: string;
  version: string;
  status: 'built-in' | 'enabled' | 'disabled';
  builtIn: boolean;
}

interface LanguagesResponse {
  defaultLanguage: string | null;
  languages: LanguageRow[];
}

interface SessionRow {
  tenant: string;
  current: boolean;
  createdAt: string;
  lastActivityAt: string;
  expiresAt: string;
}

interface SessionsResponse {
  sessions: SessionRow[];
}

/** Known server codes translate; everything else keeps the server text
 * (the LoginPage fallback) or the network hint. */
const ERROR_KEYS: Record<string, string> = {
  email_taken: 'settings:account.emailTaken',
  validation_error: 'errors:validation',
  password_mismatch: 'auth:passwordMismatch',
};

export function accountErrorMessage(error: unknown, t: TFunction): string {
  if (error instanceof ApiError) {
    const key = ERROR_KEYS[error.code];
    return key !== undefined ? t(key) : error.message;
  }
  return t('errors:network');
}

/** Initials for the avatar: first letters of the first two words of the
 * name, falling back to the first letter of the e-mail address. */
export function initialsFor(name: string, email: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  if (words.length > 0) {
    return words
      .slice(0, 2)
      .map((word) => word.charAt(0).toUpperCase())
      .join('');
  }
  return email.charAt(0).toUpperCase();
}

const PASSWORD_MIN = 12;

/** One on-the-fly editable line: blur or Enter commits, a failed write
 * reverts the input to the value the server actually holds. */
function InlineField({
  id,
  label,
  value,
  commitKey,
  toastText,
}: {
  id: string;
  label: string;
  value: string;
  /** Payload key written through PUT /api/account. */
  commitKey: 'name' | 'email';
  toastText: string;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const edit = useMutation({
    mutationFn: (next: string) =>
      api<AccountUpdateResponse>('/api/account', { method: 'PUT', body: { [commitKey]: next } }),
    onSuccess: () => {
      setDraft(null);
      void queryClient.invalidateQueries({ queryKey: meQueryKey });
      toast({ text: toastText });
    },
    onError: (error) => {
      setDraft(null);
      toast({ text: accountErrorMessage(error, t) });
    },
  });

  const shown = draft ?? value;
  const commit = (): void => {
    const next = shown.trim();
    if (draft === null || next === value || next.length === 0) {
      setDraft(null);
      return;
    }
    edit.mutate(next);
  };

  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        type="text"
        value={shown}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.currentTarget.blur();
          }
        }}
      />
    </div>
  );
}

/** The password change dialog (card E2): current + new + repeat, the
 * existing policy (min 12) guides via the hint and the enable condition. */
function PasswordDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [serverError, setServerError] = useState<string | null>(null);
  const mismatch = repeat.length > 0 && next !== repeat;

  const change = useMutation({
    mutationFn: () =>
      api<Record<string, never>>('/api/account/password', {
        method: 'POST',
        body: { current, next },
      }),
    onSuccess: () => {
      toast({ text: t('settings:account.password.changed') });
      onClose();
    },
    onError: (error) => setServerError(accountErrorMessage(error, t)),
  });

  return (
    <FormDialog
      title={t('settings:account.password.title')}
      submitLabel={t('settings:account.password.title')}
      busyLabel={t('settings:account.password.title')}
      canSubmit={current.length > 0 && next.length >= PASSWORD_MIN && next === repeat && !mismatch}
      pending={change.isPending}
      error={serverError}
      onClose={onClose}
      onSubmit={() => {
        setServerError(null);
        change.mutate();
      }}
    >
      <TextField
        id="account-password-current"
        label={t('settings:account.password.current')}
        value={current}
        type="password"
        autoComplete="current-password"
        onChange={setCurrent}
      />
      <TextField
        id="account-password-next"
        label={t('settings:account.password.next')}
        value={next}
        type="password"
        autoComplete="new-password"
        hint={t('settings:account.password.policy')}
        onChange={setNext}
      />
      <TextField
        id="account-password-repeat"
        label={t('settings:account.password.repeat')}
        value={repeat}
        type="password"
        autoComplete="new-password"
        error={mismatch ? t('settings:account.password.mismatch') : undefined}
        onChange={setRepeat}
      />
    </FormDialog>
  );
}

export function AccountPage() {
  const { t } = useTranslation();
  const toast = useToast();
  const me = useAuthMe();
  const queryClient = useQueryClient();
  // setTheme (not selectTheme): a tile pick on this page is an explicit
  // personal choice — it pins the theme in manual mode so even a dark tile
  // paints immediately while "follow system" would only arm the partner.
  const { theme, setTheme, clearThemeChoice } = useTheme();
  const [passwordOpen, setPasswordOpen] = useState(false);

  const languages = useQuery({
    queryKey: ['languages'],
    queryFn: () => api<LanguagesResponse>('/api/languages'),
    enabled: me.data !== undefined,
    retry: false,
  });
  const sessions = useQuery({
    queryKey: ['account', 'sessions'],
    queryFn: () => api<SessionsResponse>('/api/account/sessions'),
    enabled: me.data !== undefined,
    retry: false,
  });

  const localeChange = useMutation({
    mutationFn: (code: string | null) =>
      api<AccountUpdateResponse>('/api/account', { method: 'PUT', body: { locale: code } }),
    onSuccess: () => {
      // LanguageSync re-applies the UI language from the refreshed `me`.
      void queryClient.invalidateQueries({ queryKey: meQueryKey });
      toast({ text: t('settings:account.languageSaved') });
    },
    onError: (error) => toast({ text: accountErrorMessage(error, t) }),
  });

  const signOutOthers = useMutation({
    mutationFn: () =>
      api<{ signedOut: number }>('/api/account/sessions/sign-out-others', { method: 'POST' }),
    onSuccess: (answer) => {
      void queryClient.invalidateQueries({ queryKey: ['account', 'sessions'] });
      toast({
        text: t(
          answer.signedOut === 1
            ? 'settings:account.sessionsSignedOutOne'
            : 'settings:account.sessionsSignedOutOther',
          { count: answer.signedOut },
        ),
      });
    },
    onError: (error) => toast({ text: accountErrorMessage(error, t) }),
  });

  if (me.data === undefined) {
    return <LoadingNote />;
  }
  const user = me.data.user;

  const rows = languages.data?.languages ?? [];
  const selectable = rows.filter((row) => row.code === 'en' || row.status === 'enabled');
  const instanceDefaultName = rows.find((row) => row.code === me.data?.instanceUiLanguage)?.name;
  const formatTime = (iso: string): string =>
    new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
      new Date(iso),
    );
  const otherSessions = (sessions.data?.sessions ?? []).filter((row) => !row.current);

  return (
    <>
      <div className="settings-page-title">
        <h1>{t('settings:account.title')}</h1>
        <p>{t('settings:account.subtitle')}</p>
      </div>

      <section className="account-identity">
        <span className="account-avatar" aria-label={t('settings:account.avatarAria')}>
          {initialsFor(user.name, user.email)}
        </span>
        <div className="account-identity__fields">
          <InlineField
            id="account-name"
            label={t('settings:account.name')}
            value={user.name}
            commitKey="name"
            toastText={t('settings:account.nameSaved')}
          />
          <InlineField
            id="account-email"
            label={t('settings:account.email')}
            value={user.email}
            commitKey="email"
            toastText={t('settings:account.emailSaved')}
          />
        </div>
      </section>

      <section className="account-section">
        <h2 className="settings-section__label">{t('settings:account.languageTitle')}</h2>
        <select
          className="lang-default__select"
          aria-label={t('settings:account.languageTitle')}
          value={user.locale ?? ''}
          onChange={(event) =>
            localeChange.mutate(event.target.value === '' ? null : event.target.value)
          }
        >
          <option value="">
            {instanceDefaultName !== undefined
              ? t('settings:account.languageDefault', { name: instanceDefaultName })
              : t('settings:account.languageDefaultNone')}
          </option>
          {selectable.map((row) => (
            <option key={row.code} value={row.code}>
              {row.name}
            </option>
          ))}
        </select>
      </section>

      <section className="account-section">
        <h2 className="settings-section__label">{t('settings:account.themeTitle')}</h2>
        <p className="account-section__hint">{t('settings:account.themeHint')}</p>
        <ThemePicker selected={theme} onPick={(id) => setTheme(id)} />
        <div>
          <button
            type="button"
            className="token-chip"
            onClick={() => {
              void clearThemeChoice().then(
                () => toast({ text: t('settings:account.themeResetDone') }),
                () => toast({ text: t('errors:network') }),
              );
            }}
          >
            {t('settings:account.themeReset')}
          </button>
        </div>
      </section>

      <section className="account-section">
        <h2 className="settings-section__label">{t('settings:account.passwordTitle')}</h2>
        <p className="account-section__hint">{t('settings:account.passwordHintText')}</p>
        <div>
          <button type="button" className="token-chip" onClick={() => setPasswordOpen(true)}>
            {t('settings:account.passwordButton')}
          </button>
        </div>
        {passwordOpen && <PasswordDialog onClose={() => setPasswordOpen(false)} />}
      </section>

      <section className="account-section">
        <h2 className="settings-section__label">{t('settings:account.sessionsTitle')}</h2>
        <table className="token-table account-sessions__table">
          <thead>
            <tr>
              <th>{t('settings:account.sessionsTenant')}</th>
              <th>{t('settings:account.sessionsCreated')}</th>
              <th>{t('settings:account.sessionsActivity')}</th>
              <th>{t('settings:account.sessionsExpires')}</th>
            </tr>
          </thead>
          <tbody>
            {(sessions.data?.sessions ?? []).map((row, index) => (
              <tr key={`${row.createdAt}-${index}`}>
                <td>
                  {row.tenant}
                  {row.current && (
                    <span className="lang-badge">{t('settings:account.sessionsCurrent')}</span>
                  )}
                </td>
                <td>{formatTime(row.createdAt)}</td>
                <td>{formatTime(row.lastActivityAt)}</td>
                <td>{formatTime(row.expiresAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div>
          <button
            type="button"
            className="token-danger"
            disabled={otherSessions.length === 0 || signOutOthers.isPending}
            onClick={() => signOutOthers.mutate()}
          >
            {t('settings:account.sessionsSignOut')}
          </button>
        </div>
      </section>

      <section className="account-section">
        <p className="account-section__hint">{t('settings:account.tokensHint')}</p>
        <div>
          <Link className="token-chip" to="/settings/tokens">
            {t('settings:account.tokensLink')}
          </Link>
        </div>
      </section>
    </>
  );
}
