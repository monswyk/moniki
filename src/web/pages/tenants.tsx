import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Navigate, useNavigate } from 'react-router';
import { useState } from 'react';
import { api } from '../api/client';
import { meQueryKey, useAuthMe, type AuthUser, type TenantSummary } from '../auth';
import { FormDialog } from '../components/Dialog';
import { ErrorNote } from './shared';

/**
 * Page "Tenants" (card U13, Tenants.dc.html): the instance administrator's
 * table of all tenants — name, short name, member count, status badge,
 * creation date — plus the create dialog that pairs a new tenant with the
 * first administrator's U11 invitation (its one-time link is shown exactly
 * once). All four tenant services guard the `instanceAdmin` action, so a
 * plain member is redirected away before any request is made, mirroring the
 * admin redirect of card U12; the settings menu (card U8) already hides the
 * entry for everyone below instance admin.
 *
 * The screen shows two row actions: an active tenant offers "Open" (the
 * tenant choice of card 10 — entering a tenant requires membership there,
 * the service answers 403 otherwise), a disabled one offers "Enable". The
 * screen has no per-row "Disable" control, so this page does not invent one
 * (`tenants.disable` stays a service/API operation, noted in the report).
 */

interface TenantRow {
  id: string;
  name: string;
  slug: string;
  memberCount: number;
  status: 'active' | 'disabled';
  createdAt: string;
}

interface TenantCreated {
  tenant: TenantRow;
  invitation: { id: string; email: string; role: string; url: string; expiresAt: string };
}

/** Mirrors the `tenants.create` rule for the client-side submit gate. */
const SLUG_PATTERN = /^[a-z0-9-]{2,40}$/;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function TenantsPage() {
  const { t, i18n } = useTranslation();
  const me = useAuthMe();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const isInstanceAdmin = me.data?.user.isInstanceAdmin === true;

  const tenants = useQuery({
    queryKey: ['admin', 'tenants'],
    queryFn: () => api<{ tenants: TenantRow[] }>('/api/admin/tenants'),
    enabled: isInstanceAdmin,
  });

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['admin', 'tenants'] });
  };

  const enable = useMutation({
    mutationFn: (slug: string) =>
      api<TenantRow>(`/api/admin/tenants/${slug}/enable`, { method: 'POST' }),
    onSuccess: refresh,
  });

  // "Open" reuses `auth.selectTenant` — exactly the tenant choice of card
  // 10, so an instance admin without membership in that tenant gets the
  // service's 403 as an error note instead of a broken navigation.
  const open = useMutation({
    mutationFn: (slug: string) =>
      api<TenantSummary>('/api/auth/tenant', { method: 'POST', body: { tenantKey: slug } }),
    onSuccess: (tenant) => {
      queryClient.setQueryData<AuthUser>(meQueryKey, (previous) =>
        previous === undefined ? previous : { ...previous, tenant },
      );
      navigate(`/t/${tenant.key}`, { replace: true });
    },
  });

  const formatDate = (value: string): string =>
    new Intl.DateTimeFormat(i18n.language, {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(new Date(value));

  if (!isInstanceAdmin) {
    // The menu hides this entry for everyone else; a typed URL bounces back
    // to the page every signed-in user may see (the services would 403).
    return <Navigate to="/settings/appearance" replace />;
  }

  return (
    <>
      <div className="tenants-header">
        <div className="settings-page-title">
          <h1>{t('settings:tenants')}</h1>
          <p>{t('settings:tenantsSub')}</p>
        </div>
        <button type="button" className="tenants-primary" onClick={() => setCreating(true)}>
          {t('settings:createTenant')}
        </button>
      </div>

      {tenants.isError && <ErrorNote error={tenants.error} />}
      {enable.isError && <ErrorNote error={enable.error} />}
      {open.isError && <ErrorNote error={open.error} />}

      <div className="tenants-table-card">
        <table className="tenants-table">
          <thead>
            <tr>
              <th>{t('settings:colName')}</th>
              <th>{t('settings:colSlug')}</th>
              <th>{t('settings:colMembers')}</th>
              <th>{t('settings:colStatus')}</th>
              <th>{t('settings:colCreated')}</th>
              <th>
                <span className="tenants-hidden">{t('settings:rowActions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {tenants.isPending && (
              <tr>
                <td colSpan={6} className="tenants-table__muted">
                  {t('common:loading')}
                </td>
              </tr>
            )}
            {!tenants.isPending && (tenants.data?.tenants.length ?? 0) === 0 && (
              <tr>
                <td colSpan={6} className="tenants-table__muted">
                  {t('common:emptyOverview')}
                </td>
              </tr>
            )}
            {tenants.data?.tenants.map((tenant) => (
              <tr key={tenant.id}>
                <td className="tenants-name">{tenant.name}</td>
                <td className="tenants-slug">{tenant.slug}</td>
                <td className="tenants-table__muted">{tenant.memberCount}</td>
                <td>
                  <span
                    className={`tenants-badge ${
                      tenant.status === 'active'
                        ? 'tenants-badge--active'
                        : 'tenants-badge--disabled'
                    }`}
                  >
                    {tenant.status === 'active'
                      ? t('settings:statusActive')
                      : t('settings:statusDisabled')}
                  </span>
                </td>
                <td className="tenants-table__muted">{formatDate(tenant.createdAt)}</td>
                <td className="tenants-actions-cell">
                  {tenant.status === 'active' ? (
                    <button
                      type="button"
                      className="tenants-row-action"
                      onClick={() => open.mutate(tenant.slug)}
                      disabled={open.isPending}
                    >
                      {t('settings:openTenant')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="tenants-row-action"
                      onClick={() => enable.mutate(tenant.slug)}
                      disabled={enable.isPending}
                    >
                      {t('settings:enableTenant')}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {creating && (
        <CreateTenantDialog
          onClose={() => setCreating(false)}
          onDone={() => {
            setCreating(false);
            refresh();
          }}
        />
      )}
    </>
  );
}

/** Create dialog per Tenants.dc.html (top-aligned 480 px, U12 recipe):
 * name, short name with the live address hint, first admin's e-mail. After
 * success the fields are replaced by the one-time invitation link and the
 * submit button turns into "Done". */
function CreateTenantDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const create = useMutation({
    mutationFn: () =>
      api<TenantCreated>('/api/admin/tenants', {
        method: 'POST',
        body: { name: name.trim(), slug: slug.trim(), adminEmail: adminEmail.trim() },
      }),
    onSuccess: (created) => setLink(created.invitation.url),
  });

  const copy = (): void => {
    if (link === null) {
      return;
    }
    // jsdom and plain-http contexts may have no clipboard — the URL stays
    // selectable in the read-only field, so a failing copy is not an error.
    void Promise.resolve(navigator.clipboard?.writeText(link))
      .then(() => setCopied(true))
      .catch(() => undefined);
  };

  const trimmedSlug = slug.trim();
  const canSubmit =
    link !== null ||
    (name.trim() !== '' && SLUG_PATTERN.test(trimmedSlug) && adminEmail.trim() !== '');

  return (
    <FormDialog
      title={t('settings:createTenant')}
      scrimClassName="dialog-scrim--tenants"
      submitLabel={link === null ? t('settings:createAndInvite') : t('settings:done')}
      busyLabel={t('common:creating')}
      canSubmit={canSubmit}
      pending={create.isPending}
      error={create.isError ? errorMessage(create.error) : null}
      onClose={onClose}
      onSubmit={() => {
        if (link === null) {
          create.mutate();
        } else {
          onDone();
        }
      }}
    >
      {link === null ? (
        <>
          <p className="tenants-dialog-sub">{t('settings:tenantsDialogSub')}</p>
          <div className="field">
            <label className="field__label" htmlFor="tenant-name">
              {t('settings:colName')}
            </label>
            <input
              id="tenant-name"
              type="text"
              value={name}
              autoComplete="off"
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="field">
            <label className="field__label" htmlFor="tenant-slug">
              {t('settings:colSlug')}
            </label>
            <input
              id="tenant-slug"
              type="text"
              className="tenants-input--mono"
              value={slug}
              autoComplete="off"
              onChange={(event) => setSlug(event.target.value)}
            />
            <span className="field__hint">
              {t('settings:slugHint', { slug: trimmedSlug === '' ? '…' : trimmedSlug })}
            </span>
          </div>
          <div className="field">
            <label className="field__label" htmlFor="tenant-admin-email">
              {t('settings:adminEmailLabel')}
            </label>
            <input
              id="tenant-admin-email"
              type="email"
              value={adminEmail}
              autoComplete="off"
              onChange={(event) => setAdminEmail(event.target.value)}
            />
          </div>
        </>
      ) : (
        <div className="field">
          <span className="field__label">{t('settings:inviteLink')}</span>
          <div className="tenants-invite-link">
            <input readOnly value={link} aria-label={t('settings:inviteLink')} />
            <button type="button" className="tenants-copy" onClick={copy}>
              {copied ? t('settings:copied') : t('settings:copy')}
            </button>
          </div>
          <span className="field__hint">{t('settings:inviteHint')}</span>
        </div>
      )}
    </FormDialog>
  );
}
