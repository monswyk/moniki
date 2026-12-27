import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { api } from './api/client';

export interface TenantSummary {
  key: string;
  name: string;
  role: 'admin' | 'user';
}

/** Output of `auth.me` / `auth.login` (src/server/auth/services.ts). */
export interface AuthUser {
  user: {
    id: string;
    email: string;
    name: string;
    isInstanceAdmin: boolean;
    /** Present on `auth.me`; drives the UI language (docs/spec/07).
     * `null` means "no personal choice" (card E2): the instance default,
     * the browser language or English applies. */
    locale?: string | null;
  };
  tenant: TenantSummary | null;
  tenants: TenantSummary[];
  /** Instance default UI language (card E1, `languages.setDefault`). */
  instanceUiLanguage?: string | null;
}

export interface SystemInfo {
  version: string;
  commit: string;
  /** Source address of this version (SOURCE_URL, card L1); shown as the href
   * of the footer link. */
  sourceUrl?: string;
}

export const meQueryKey = ['auth', 'me'] as const;

/** The signed-in user; the query errors (no retry) when there is no session. */
export function useAuthMe() {
  return useQuery({
    queryKey: meQueryKey,
    queryFn: () => api<AuthUser>('/api/auth/me'),
    retry: false,
    staleTime: 30_000,
  });
}

/** Ends the session, empties the cache and lands on the login page. */
export function useLogout() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: () => api<Record<string, never>>('/api/auth/logout', { method: 'POST', body: {} }),
    onSuccess: () => {
      queryClient.clear();
      navigate('/login', { replace: true });
    },
  });
}
