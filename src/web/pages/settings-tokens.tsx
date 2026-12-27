import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api/client';
import { useAuthMe } from '../auth';
import { ErrorNote, LoadingNote } from './shared';
import '../styles/settings-extra.css';

/**
 * Page "API tokens" (card E1): personal bearer tokens for the MCP endpoint
 * and the API (GET/POST/DELETE `/api/tokens`). The raw secret appears only
 * in the POST answer and is shown exactly once in an inline dialog; closing
 * it drops the value from state and refetches the list. Tenant admins get an
 * extra section with the foreign tokens of their tenant (the server already
 * includes them in the list answer); everyone else ignores those rows.
 */

// i18n-keys: settings:tokens.title settings:tokens.subtitle settings:tokens.yourTokens settings:tokens.allTokens settings:tokens.colName settings:tokens.colOwner settings:tokens.colCreated settings:tokens.colLastUsed settings:tokens.colExpires settings:tokens.revoke settings:tokens.confirmRevoke settings:tokens.cancel settings:tokens.never settings:tokens.noExpiry settings:tokens.empty settings:tokens.nameLabel settings:tokens.expiryLabel settings:tokens.create settings:tokens.secretTitle settings:tokens.secretAria settings:tokens.secretOnce settings:tokens.copy settings:tokens.copied settings:tokens.done settings:tokens.mcpTitle settings:tokens.mcpHint settings:tokens.mcpHeader

interface TokenRowData {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  ownerId: string;
  ownerName: string | null;
}

interface TokensResponse {
  tokens: TokenRowData[];
}

/** POST /api/tokens answer — the only place the raw `token` appears. */
interface TokenCreated {
  id: string;
  name: string;
  token: string;
  expiresAt: string | null;
}

const tokensQueryKey = ['api-tokens'] as const;

/** Dates through the app's Intl pattern (undefined locale, medium date). */
function formatDate(value: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(value));
}

/**
 * Whole days from today until the `YYYY-MM-DD` picker value: `undefined`
 * for "no expiry" (empty field), `null` for an invalid or past date, the
 * day count clamped to >= 1 otherwise.
 */
function expiryDays(value: string): number | null | undefined {
  if (value.trim() === '') {
    return undefined;
  }
  const target = new Date(`${value}T00:00:00`);
  if (Number.isNaN(target.getTime())) {
    return null;
  }
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.ceil((target.getTime() - today.getTime()) / 86_400_000);
  if (days < 0) {
    return null;
  }
  return Math.max(1, days);
}

/** The once-shown secret card (card E1): focus lands on the close button,
 * Esc closes, the Copy button falls back to a hidden textarea when the
 * async clipboard API is unavailable (plain-http contexts, jsdom). */
function SecretCard({ created, onClose }: { created: TokenCreated; onClose: () => void }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(created.token);
    } catch {
      const area = document.createElement('textarea');
      area.value = created.token;
      area.setAttribute('readonly', '');
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand('copy');
      } catch {
        // No clipboard at all — the read-only field stays selectable.
      }
      area.remove();
    }
    setCopied(true);
  };

  return (
    <div
      className="token-secret"
      role="dialog"
      aria-modal="true"
      aria-label={t('settings:tokens.secretTitle')}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          onClose();
        }
      }}
    >
      <h2 className="settings-section__label">{t('settings:tokens.secretTitle')}</h2>
      <div className="token-secret__row">
        <input
          className="token-secret__value"
          readOnly
          value={created.token}
          aria-label={t('settings:tokens.secretAria')}
        />
        <button type="button" className="token-chip" onClick={() => void copy()}>
          {copied ? t('settings:tokens.copied') : t('settings:tokens.copy')}
        </button>
      </div>
      <p className="token-secret__note">{t('settings:tokens.secretOnce')}</p>
      <div className="token-secret__actions">
        <button type="button" className="token-primary" ref={closeRef} onClick={onClose}>
          {t('settings:tokens.done')}
        </button>
      </div>
    </div>
  );
}

/** One list row; the action cell flips into Confirm/Cancel (Enter on the
 * open row confirms, Escape cancels — both reach us via the bubbling
 * keydown of the focused button). Admins may revoke foreign tokens (the
 * service allows it for the tenant admin), so both sections pass
 * `showRevoke`. */
function TokenTableRow({
  token,
  showOwner,
  showRevoke,
  confirming,
  pending,
  onAsk,
  onConfirm,
  onCancel,
}: {
  token: TokenRowData;
  showOwner: boolean;
  showRevoke: boolean;
  confirming: boolean;
  pending: boolean;
  onAsk: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!confirming) {
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      onConfirm();
    } else if (event.key === 'Escape') {
      onCancel();
    }
  };
  return (
    <tr>
      <td>{token.name}</td>
      {showOwner && <td className="token-table__muted">{token.ownerName ?? ''}</td>}
      <td className="token-table__muted">{formatDate(token.createdAt)}</td>
      <td className="token-table__muted">
        {token.lastUsedAt === null ? t('settings:tokens.never') : formatDate(token.lastUsedAt)}
      </td>
      <td className="token-table__muted">
        {token.expiresAt === null ? t('settings:tokens.noExpiry') : formatDate(token.expiresAt)}
      </td>
      <td>
        <div className="token-row__actions" onKeyDown={onKeyDown}>
          {confirming && showRevoke ? (
            <>
              <button type="button" className="token-danger" disabled={pending} onClick={onConfirm}>
                {t('settings:tokens.confirmRevoke')}
              </button>
              <button type="button" className="token-chip" onClick={onCancel}>
                {t('settings:tokens.cancel')}
              </button>
            </>
          ) : showRevoke ? (
            <button type="button" className="token-chip" disabled={pending} onClick={onAsk}>
              {t('settings:tokens.revoke')}
            </button>
          ) : null}
        </div>
      </td>
    </tr>
  );
}

export function TokensPage() {
  const { t } = useTranslation();
  const me = useAuthMe();
  const queryClient = useQueryClient();
  const isTenantAdmin = me.data?.tenant?.role === 'admin';
  const userId = me.data?.user.id;

  const tokens = useQuery({
    queryKey: tokensQueryKey,
    queryFn: () => api<TokensResponse>('/api/tokens'),
    enabled: me.data !== undefined,
    retry: false,
  });

  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState('');
  // The created token — the secret lives ONLY here and never outlives the
  // dialog: `closeSecret` clears it and refetches the list.
  const [created, setCreated] = useState<TokenCreated | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  const days = expiryDays(expiry);
  const canCreate = name.trim().length > 0 && days !== null;

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: tokensQueryKey });
  };

  const create = useMutation({
    mutationFn: () =>
      api<TokenCreated>('/api/tokens', {
        method: 'POST',
        body: {
          name: name.trim(),
          ...(days === undefined || days === null ? {} : { expiresInDays: days }),
        },
      }),
    onSuccess: (response) => {
      setCreated(response);
      setName('');
      setExpiry('');
    },
  });

  const revoke = useMutation({
    mutationFn: (id: string) =>
      api<Record<string, never>>(`/api/tokens/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setConfirmingId(null);
      refresh();
    },
    // A 404 (or any other failure) lands in the ErrorNote below the lists.
    onError: () => setConfirmingId(null),
  });

  const closeSecret = (): void => {
    setCreated(null);
    refresh();
  };

  const rows = tokens.data?.tokens ?? [];
  const ownRows = rows.filter((token) => token.ownerId === userId);
  const foreignRows = rows.filter((token) => token.ownerId !== userId);
  // Derived at render — the MCP endpoint always carries the current origin.
  const endpoint = `${window.location.origin}/mcp`;

  const renderTable = (list: TokenRowData[], showOwner: boolean): ReactElement => (
    <table className="token-table">
      <thead>
        <tr>
          <th>{t('settings:tokens.colName')}</th>
          {showOwner && <th>{t('settings:tokens.colOwner')}</th>}
          <th>{t('settings:tokens.colCreated')}</th>
          <th>{t('settings:tokens.colLastUsed')}</th>
          <th>{t('settings:tokens.colExpires')}</th>
          <th aria-hidden="true" />
        </tr>
      </thead>
      <tbody>
        {list.map((token) => (
          <TokenTableRow
            key={token.id}
            token={token}
            showOwner={showOwner}
            showRevoke
            confirming={confirmingId === token.id}
            pending={revoke.isPending}
            onAsk={() => setConfirmingId(token.id)}
            onConfirm={() => revoke.mutate(token.id)}
            onCancel={() => setConfirmingId(null)}
          />
        ))}
      </tbody>
    </table>
  );

  return (
    <>
      <div className="settings-page-title">
        <h1>{t('settings:tokens.title')}</h1>
        <p>{t('settings:tokens.subtitle')}</p>
      </div>
      {created !== null && <SecretCard created={created} onClose={closeSecret} />}
      {tokens.isError && <ErrorNote error={tokens.error} />}
      {revoke.isError && <ErrorNote error={revoke.error} />}

      <section className="token-section">
        <h2 className="settings-section__label">{t('settings:tokens.yourTokens')}</h2>
        {tokens.isLoading ? (
          <LoadingNote />
        ) : ownRows.length === 0 ? (
          <p className="token-empty">{t('settings:tokens.empty')}</p>
        ) : (
          renderTable(ownRows, false)
        )}
      </section>

      {isTenantAdmin && (
        <section className="token-section">
          <h2 className="settings-section__label">{t('settings:tokens.allTokens')}</h2>
          {tokens.isLoading ? (
            <LoadingNote />
          ) : foreignRows.length === 0 ? (
            <p className="token-empty">{t('settings:tokens.empty')}</p>
          ) : (
            renderTable(foreignRows, true)
          )}
        </section>
      )}

      <section className="token-create">
        <form
          className="token-create__form"
          onSubmit={(event) => {
            event.preventDefault();
            if (canCreate && !create.isPending) {
              create.mutate();
            }
          }}
        >
          <label className="token-field" htmlFor="token-name">
            <span className="token-field__label">{t('settings:tokens.nameLabel')}</span>
            <input
              id="token-name"
              type="text"
              value={name}
              required
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="token-field" htmlFor="token-expiry">
            <span className="token-field__label">{t('settings:tokens.expiryLabel')}</span>
            <input
              id="token-expiry"
              type="date"
              value={expiry}
              onChange={(event) => setExpiry(event.target.value)}
            />
          </label>
          <button type="submit" className="token-primary" disabled={!canCreate || create.isPending}>
            {t('settings:tokens.create')}
          </button>
        </form>
        {create.isError && <ErrorNote error={create.error} />}
      </section>

      <section className="token-hint" aria-label={t('settings:tokens.mcpTitle')}>
        <p>{t('settings:tokens.mcpHint', { endpoint })}</p>
        <code>{t('settings:tokens.mcpHeader')}</code>
      </section>
    </>
  );
}
