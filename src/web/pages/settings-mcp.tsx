import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api/client';
import { useAuthMe } from '../auth';
import { copyToClipboard } from '../clipboard';
import { ErrorNote, LoadingNote } from './shared';
import '../styles/settings-extra.css';

/**
 * Page "MCP and API" (card F7, screens Mcp.dc.html / McpLight.dc.html):
 * the tenant MCP switch (tenant admins only, services from
 * `preferences.ts`), the personal token list, the foreign token list for
 * tenant admins, the create card (name, access, optional expiry) with the
 * once-shown secret and the "Connect a client" block (address, header and
 * Claude Code command). While MCP is off the connect block is replaced by a
 * short notice — the tokens stay usable for the API. The raw secret lives
 * only in this component's state and never outlives the secret card.
 */

// i18n-keys: settings:tokens.title settings:tokens.subtitle settings:tokens.tenantTitle settings:tokens.tenantHint settings:tokens.switchAria settings:tokens.mcpOn settings:tokens.mcpOff settings:tokens.instanceOff settings:tokens.confirmOff settings:tokens.offNotice settings:tokens.yourTokens settings:tokens.otherTokens settings:tokens.colName settings:tokens.colAccess settings:tokens.colOwner settings:tokens.colCreated settings:tokens.colLastUsed settings:tokens.colExpires settings:tokens.colAction settings:tokens.accessRead settings:tokens.accessFull settings:tokens.empty settings:tokens.revoke settings:tokens.confirmRevoke settings:tokens.cancel settings:tokens.never settings:tokens.noExpiry settings:tokens.newToken settings:tokens.nameLabel settings:tokens.namePlaceholder settings:tokens.accessLabel settings:tokens.expiryLabel settings:tokens.create settings:tokens.secretTitle settings:tokens.secretAria settings:tokens.secretOnce settings:tokens.copy settings:tokens.copied settings:tokens.done settings:tokens.connectTitle settings:tokens.connectHint settings:tokens.addressLabel settings:tokens.headerLabel settings:tokens.headerValue settings:tokens.desktopLabel settings:tokens.desktopHint settings:tokens.desktopDownload settings:tokens.claudeCodeLabel settings:tokens.commandTemplate settings:tokens.copyAddress settings:tokens.copyHeader settings:tokens.copyCommand

interface TokenRowData {
  id: string;
  name: string;
  access: 'read' | 'full';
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
  access: 'read' | 'full';
  token: string;
  expiresAt: string | null;
}

/** GET /api/tenant/settings answer: the tenant layer plus the instance
 * MCP switch (card F7 — the page must know MCP_ENABLED without exposing
 * the instance-admin-only system.instance service). */
interface TenantSettingsResponse {
  settings: { mcpEnabled?: boolean };
  instanceMcpEnabled: boolean;
}

const tokensQueryKey = ['api-tokens'] as const;
const tenantSettingsQueryKey = ['tenant-settings'] as const;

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

/** Outlined chip with a Copy/Copied flip — every copy button on the screen
 * (secret, address, header, command). */
function CopyChip({ text, label }: { text: string; label: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    await copyToClipboard(text);
    setCopied(true);
  };
  return (
    <button type="button" className="token-chip" onClick={() => void copy()}>
      {copied ? t('settings:tokens.copied') : label}
    </button>
  );
}

/** The once-shown secret card inside the "New token" card (screen geometry:
 * green hairline, mono value, Copy + Done chips). Focus lands on Done, Esc
 * closes; closing drops the secret from state (card E1 behaviour). */
function SecretCard({ created, onClose }: { created: TokenCreated; onClose: () => void }) {
  const { t } = useTranslation();
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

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
      <p className="token-secret__lead">{t('settings:tokens.secretOnce')}</p>
      <div className="token-secret__row">
        <code className="token-secret__value" aria-label={t('settings:tokens.secretAria')}>
          {created.token}
        </code>
        <CopyChip text={created.token} label={t('settings:tokens.copy')} />
        <button type="button" className="token-chip" ref={closeRef} onClick={onClose}>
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
      <th scope="row">{token.name}</th>
      <td className="token-table__muted">
        {token.access === 'read'
          ? t('settings:tokens.accessRead')
          : t('settings:tokens.accessFull')}
      </td>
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

export function McpPage() {
  const { t } = useTranslation();
  const me = useAuthMe();
  const queryClient = useQueryClient();
  const isTenantAdmin = me.data?.tenant?.role === 'admin';
  const tenantName = me.data?.tenant?.name ?? '';
  const userId = me.data?.user.id;

  const tokens = useQuery({
    queryKey: tokensQueryKey,
    queryFn: () => api<TokensResponse>('/api/tokens'),
    enabled: me.data !== undefined,
    retry: false,
  });

  // Tenant MCP layer + the instance switch (default-on rule mirrors the
  // MCP route: only an explicit false turns the tenant off).
  const tenantSettings = useQuery({
    queryKey: tenantSettingsQueryKey,
    queryFn: () => api<TenantSettingsResponse>('/api/tenant/settings'),
    enabled: me.data !== undefined,
    retry: false,
  });
  const instanceEnabled = tenantSettings.data?.instanceMcpEnabled ?? true;
  const tenantEnabled = tenantSettings.data?.settings?.mcpEnabled !== false;
  const mcpOff = !instanceEnabled || !tenantEnabled;

  const [name, setName] = useState('');
  const [access, setAccess] = useState<'read' | 'full'>('read');
  const [expiry, setExpiry] = useState('');
  // The created token — the secret lives ONLY here and never outlives the
  // secret card: `closeSecret` clears it and refetches the list.
  const [created, setCreated] = useState<TokenCreated | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  // Turning the tenant switch off asks first (connected clients lose access
  // immediately); turning it on applies directly.
  const [confirmingMcpOff, setConfirmingMcpOff] = useState(false);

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
          access,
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

  const updateMcp = useMutation({
    mutationFn: (enabled: boolean) =>
      api<TenantSettingsResponse>('/api/tenant/settings', {
        method: 'PUT',
        body: { mcpEnabled: enabled },
      }),
    onSuccess: () => {
      setConfirmingMcpOff(false);
      void queryClient.invalidateQueries({ queryKey: tenantSettingsQueryKey });
    },
  });

  const closeSecret = (): void => {
    setCreated(null);
    refresh();
  };

  const rows = tokens.data?.tokens ?? [];
  const ownRows = rows.filter((token) => token.ownerId === userId);
  const foreignRows = rows.filter((token) => token.ownerId !== userId);
  // Derived at render — the MCP address always carries the current origin.
  const endpoint = `${window.location.origin}/mcp`;
  const headerLine = t('settings:tokens.headerValue');
  // While the secret is visible the command carries the real token
  // (screen card F7 point 5); otherwise the `<token>` placeholder stays.
  const connectHeader =
    created === null ? headerLine : headerLine.replace('<token>', created.token);
  const command = t('settings:tokens.commandTemplate', { endpoint, header: connectHeader });

  const renderTable = (list: TokenRowData[], showOwner: boolean): ReactElement => (
    <div className="mcp-table__scroll">
      <table className={`mcp-table${showOwner ? ' mcp-table--other' : ''}`}>
        <thead>
          <tr>
            <th scope="col">{t('settings:tokens.colName')}</th>
            <th scope="col">{t('settings:tokens.colAccess')}</th>
            {showOwner && <th scope="col">{t('settings:tokens.colOwner')}</th>}
            <th scope="col">{t('settings:tokens.colCreated')}</th>
            <th scope="col">{t('settings:tokens.colLastUsed')}</th>
            <th scope="col">{t('settings:tokens.colExpires')}</th>
            <th scope="col">{t('settings:tokens.colAction')}</th>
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
    </div>
  );

  return (
    <>
      <div className="settings-page-title">
        <h1>{t('settings:tokens.title')}</h1>
        <p>{t('settings:tokens.subtitle')}</p>
      </div>
      {tokens.isError && <ErrorNote error={tokens.error} />}
      {revoke.isError && <ErrorNote error={revoke.error} />}
      {tenantSettings.isError && <ErrorNote error={tenantSettings.error} />}
      {updateMcp.isError && <ErrorNote error={updateMcp.error} />}

      {isTenantAdmin &&
        tenantSettings.data !== undefined &&
        (confirmingMcpOff ? (
          <section className="mcp-switch">
            <div className="mcp-switch__text">
              <h2 className="mcp-switch__title">
                {t('settings:tokens.tenantTitle', { name: tenantName })}
              </h2>
              <p className="mcp-switch__hint">{t('settings:tokens.confirmOff')}</p>
            </div>
            <div className="mcp-switch__confirm">
              <button
                type="button"
                className="token-danger"
                disabled={updateMcp.isPending}
                onClick={() => updateMcp.mutate(false)}
              >
                {t('settings:tokens.confirmRevoke')}
              </button>
              <button
                type="button"
                className="token-chip"
                onClick={() => setConfirmingMcpOff(false)}
              >
                {t('settings:tokens.cancel')}
              </button>
            </div>
          </section>
        ) : (
          <section className="mcp-switch">
            <div className="mcp-switch__text">
              <h2 className="mcp-switch__title">
                {t('settings:tokens.tenantTitle', { name: tenantName })}
              </h2>
              <p className="mcp-switch__hint">{t('settings:tokens.tenantHint')}</p>
              {!instanceEnabled && (
                <p className="mcp-switch__hint">{t('settings:tokens.instanceOff')}</p>
              )}
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={tenantEnabled}
              aria-label={t('settings:tokens.switchAria')}
              className="mcp-switch__button"
              disabled={!instanceEnabled || updateMcp.isPending}
              onClick={() => {
                if (tenantEnabled) {
                  setConfirmingMcpOff(true);
                } else {
                  updateMcp.mutate(true);
                }
              }}
            >
              <span className={`mcp-switch__track${tenantEnabled ? ' mcp-switch__track--on' : ''}`}>
                <span className="mcp-switch__knob" />
              </span>
              {tenantEnabled ? t('settings:tokens.mcpOn') : t('settings:tokens.mcpOff')}
            </button>
          </section>
        ))}

      <section className="token-section">
        <h2 className="token-section__label">{t('settings:tokens.yourTokens')}</h2>
        {tokens.isLoading ? (
          <LoadingNote />
        ) : ownRows.length === 0 ? (
          <p className="token-empty">{t('settings:tokens.empty')}</p>
        ) : (
          renderTable(ownRows, false)
        )}
      </section>

      <section className="token-create">
        <h2 className="token-create__title">{t('settings:tokens.newToken')}</h2>
        <form
          className="token-create__form"
          onSubmit={(event) => {
            event.preventDefault();
            if (canCreate && !create.isPending) {
              create.mutate();
            }
          }}
        >
          <label className="token-field token-field--name" htmlFor="token-name">
            <span className="token-field__label">{t('settings:tokens.nameLabel')}</span>
            <input
              id="token-name"
              type="text"
              value={name}
              required
              placeholder={t('settings:tokens.namePlaceholder')}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="token-field token-field--access" htmlFor="token-access">
            <span className="token-field__label">{t('settings:tokens.accessLabel')}</span>
            <select
              id="token-access"
              value={access}
              onChange={(event) => setAccess(event.target.value as 'read' | 'full')}
            >
              <option value="read">{t('settings:tokens.accessRead')}</option>
              <option value="full">{t('settings:tokens.accessFull')}</option>
            </select>
          </label>
          <label className="token-field token-field--expiry" htmlFor="token-expiry">
            <span className="token-field__label">{t('settings:tokens.expiryLabel')}</span>
            <input
              id="token-expiry"
              type="date"
              value={expiry}
              onChange={(event) => setExpiry(event.target.value)}
            />
          </label>
          <button
            type="submit"
            className="token-create__submit"
            disabled={!canCreate || create.isPending}
          >
            {t('settings:tokens.create')}
          </button>
        </form>
        {create.isError && <ErrorNote error={create.error} />}
        {created !== null && <SecretCard created={created} onClose={closeSecret} />}
      </section>

      {isTenantAdmin && (
        <section className="token-section">
          <h2 className="token-section__label">{t('settings:tokens.otherTokens')}</h2>
          {tokens.isLoading ? (
            <LoadingNote />
          ) : foreignRows.length === 0 ? (
            <p className="token-empty">{t('settings:tokens.empty')}</p>
          ) : (
            renderTable(foreignRows, true)
          )}
        </section>
      )}

      {mcpOff ? (
        <p className="mcp-off-notice">{t('settings:tokens.offNotice')}</p>
      ) : (
        <section className="mcp-connect">
          <h2 className="token-section__label">{t('settings:tokens.connectTitle')}</h2>
          <p className="mcp-connect__hint">{t('settings:tokens.connectHint')}</p>
          <div className="mcp-connect__card">
            <div className="mcp-connect__row">
              <span className="mcp-connect__label">{t('settings:tokens.addressLabel')}</span>
              <code className="mcp-connect__value">{endpoint}</code>
              <CopyChip text={endpoint} label={t('settings:tokens.copyAddress')} />
            </div>
            <div className="mcp-connect__row mcp-connect__row--divided">
              <span className="mcp-connect__label">{t('settings:tokens.headerLabel')}</span>
              <code className="mcp-connect__value">{headerLine}</code>
              <CopyChip text={headerLine} label={t('settings:tokens.copyHeader')} />
            </div>
            <div className="mcp-connect__row mcp-connect__row--divided">
              <span className="mcp-connect__label">{t('settings:tokens.desktopLabel')}</span>
              <span className="mcp-connect__text">{t('settings:tokens.desktopHint')}</span>
              <a className="token-chip" href="/downloads/moniki.mcpb" download>
                {t('settings:tokens.desktopDownload')}
              </a>
            </div>
            <div className="mcp-connect__row mcp-connect__row--divided">
              <span className="mcp-connect__label">{t('settings:tokens.claudeCodeLabel')}</span>
              <code className="mcp-connect__value">{command}</code>
              <CopyChip text={command} label={t('settings:tokens.copyCommand')} />
            </div>
          </div>
        </section>
      )}
    </>
  );
}
