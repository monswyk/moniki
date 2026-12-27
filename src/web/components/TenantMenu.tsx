import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { api } from '../api/client';
import { meQueryKey, type AuthUser, type TenantSummary } from '../auth';
import { IconCheck, IconChevronDown } from './icons';
import { useMenuNavigation } from './menu-nav';
import { useToast } from './toast';

/**
 * Header tenant selector (card F2, page screen of 27.12.2026): a button
 * showing the current tenant that opens a 248 px dropdown right-aligned
 * below it — one menuitemradio row per tenant the user may enter, the
 * current one highlighted with a check. Choosing another tenant calls the
 * existing `auth.selectTenant` service, clears the caches of the previous
 * tenant and opens `/t/<tenantKey>`; it never navigates to /select-tenant.
 * With a single membership it degrades to a static name+initial chip
 * without chevron and without a menu (card F2 task 5).
 */
export interface TenantMenuProps {
  tenants: TenantSummary[];
  currentKey: string;
  /** Controlled open state: the shell keeps user and tenant menu apart. */
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}

export function TenantMenu({ tenants, currentKey, open, onOpen, onClose }: TenantMenuProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pushToast = useToast();
  const menu = useMenuNavigation(open, { open: onOpen, close: onClose });

  const current = tenants.find((tenant) => tenant.key === currentKey) ?? tenants[0];
  const name = current?.name ?? '';
  const initials = name.trim().charAt(0).toUpperCase();

  const select = useMutation({
    mutationFn: (tenantKey: string) =>
      api<TenantSummary>('/api/auth/tenant', { method: 'POST', body: { tenantKey } }),
    onSuccess: (tenant) => {
      // Every cached query belongs to the previous tenant: drop all, then
      // write the chosen tenant into auth.me so guards see it immediately
      // (same service and cache pattern as SelectTenantPage).
      queryClient.clear();
      queryClient.setQueryData<AuthUser>(meQueryKey, (previous) =>
        previous === undefined ? previous : { ...previous, tenant },
      );
      onClose();
      navigate(`/t/${tenant.key}`);
    },
    onError: (_error, tenantKey) => {
      const target = tenants.find((tenant) => tenant.key === tenantKey);
      pushToast({ text: t('auth:tenantSwitchFailed', { name: target?.name ?? tenantKey }) });
    },
  });

  const choose = (tenantKey: string) => {
    if (tenantKey === currentKey) {
      onClose();
      return;
    }
    select.mutate(tenantKey);
  };

  // Single membership: name and initial, no chevron, no menu (task 5).
  if (tenants.length <= 1) {
    return (
      <div className="tenant-select">
        <span className="tenant-select__trigger">
          <span className="tenant-select__initials" aria-hidden="true">
            {initials}
          </span>
          <span className="app-topbar__brand">{name}</span>
        </span>
      </div>
    );
  }

  return (
    <div className="tenant-select">
      <button
        ref={menu.buttonRef}
        type="button"
        className="tenant-select__trigger"
        aria-label={name}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (open ? onClose() : onOpen())}
        onKeyDown={menu.onButtonKeyDown}
      >
        <span className="tenant-select__initials" aria-hidden="true">
          {initials}
        </span>
        <span className="app-topbar__brand">{name}</span>
        <IconChevronDown />
      </button>
      {open && (
        <div
          ref={menu.panelRef}
          className="tenant-select__menu"
          role="menu"
          aria-label={t('common:tenantMenuLabel')}
          onKeyDown={menu.onPanelKeyDown}
        >
          {tenants.map((tenant) => {
            const isCurrent = tenant.key === currentKey;
            return (
              <button
                key={tenant.key}
                type="button"
                role="menuitemradio"
                aria-checked={isCurrent}
                disabled={select.isPending}
                className={`tenant-select__item${isCurrent ? ' tenant-select__item--current' : ''}`}
                onClick={() => choose(tenant.key)}
              >
                <span className="tenant-select__item-initials" aria-hidden="true">
                  {tenant.name.trim().charAt(0).toUpperCase()}
                </span>
                <span className="tenant-select__item-name">{tenant.name}</span>
                {isCurrent && <IconCheck />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
