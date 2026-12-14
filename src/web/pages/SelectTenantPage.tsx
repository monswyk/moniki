import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { api } from '../api/client';
import { meQueryKey, useAuthMe, type AuthUser, type TenantSummary } from '../auth';

/**
 * Tenant picker shown when a session has several memberships and none is
 * selected (docs/spec/03). Picking one calls `auth.selectTenant` and writes
 * the chosen tenant into the cached `auth.me` so guards see it immediately.
 */
export function SelectTenantPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const me = useAuthMe();
  const queryClient = useQueryClient();

  const select = useMutation({
    mutationFn: (tenantKey: string) =>
      api<TenantSummary>('/api/auth/tenant', { method: 'POST', body: { tenantKey } }),
    onSuccess: (tenant) => {
      queryClient.setQueryData<AuthUser>(meQueryKey, (previous) =>
        previous === undefined ? previous : { ...previous, tenant },
      );
      navigate(`/t/${tenant.key}`, { replace: true });
    },
  });

  if (me.isPending) {
    return <p>{t('common:loading')}</p>;
  }
  if (me.data === undefined) {
    return null;
  }

  return (
    <main>
      <h1>{t('auth:selectTenantTitle')}</h1>
      <ul>
        {me.data.tenants.map((tenant) => (
          <li key={tenant.key}>
            <button
              type="button"
              onClick={() => select.mutate(tenant.key)}
              disabled={select.isPending}
            >
              {tenant.name}
            </button>
          </li>
        ))}
      </ul>
    </main>
  );
}
