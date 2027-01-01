import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Navigate } from 'react-router';
import { ApiError, api, apiUpload } from '../api/client';
import { useAuthMe } from '../auth';
import { FormDialog, TextField } from '../components/Dialog';
import { useToast } from '../components/toast';
import { ErrorNote, LoadingNote } from './shared';
import { packFolderZip } from './vaultZip';
import '../styles/settings-extra.css';

/**
 * Settings > Vaults (card V6, VaultSettings.dc.html). Tenant administration
 * surface for the LLM wiki: one switch for the whole tenant, then the table of
 * vaults with their file count, the agents that may reach them and the last
 * change, plus rename, access, export, delete, the vault trash and the folder
 * import.
 *
 * The screen is the measure reference: the switch card reuses the MCP switch
 * recipe (`mcp-switch`, already approved against Mcp.dc.html) with the
 * Vaults-specific geometry in `vaults-switch__*`, the list reuses the rounded
 * `mcp-table` with the column widths of this screen. Everything above the
 * table is exactly the screen; the row menu, the dialogs and the trash are card
 * requirements the screen does not draw (row menu per pages/users.tsx).
 *
 * While the tenant switch is off the page shows the switch and its explanation
 * only and issues no `/api/vaults/*` request at all — every vault endpoint
 * answers `vaults_disabled` (403) in that state (spec 13 §1).
 */

// ── payloads of the services this page calls ────────────────────────────────

/** Folder copy state of `vaults.overview.mirror` (card V12); null when the
 * switch was never used. Mirrors `mirrorStateSchema` in the server. */
interface MirrorState {
  enabled: boolean;
  status: 'ok' | 'error' | 'unreachable';
  lastCopyAt: string | null;
  lastError: string | null;
  foreignChanges: number;
  replaced: { path: string; mirrored: string }[];
}

/** `vaults.overview` row (src/server/services/vaults/overview.ts). */
interface OverviewRow {
  id: string;
  key: string;
  name: string;
  fileCount: number;
  lastChangeAt: string | null;
  lastChangeBy: string | null;
  lastChangeByName: string | null;
  agents: { id: string; name: string }[];
  mirror: MirrorState | null;
}

/** `vaults.trash_list` vault entries (epoch millis, like the other vault services). */
interface TrashRow {
  id: string;
  key: string;
  name: string;
  deletedAt: number;
}

type VaultRole = 'admin' | 'editor' | 'reader';
type PrincipalType = 'user' | 'group';

interface GrantRow {
  principalType: PrincipalType;
  principalId: string;
  principalName: string;
  role: VaultRole | 'none';
}

interface MemberRow {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'user';
}

interface GroupRow {
  id: string;
  name: string;
  memberCount: number;
}

/** `vaults.import_check` verdict. */
interface CheckResult {
  entries: number;
  files: number;
  folders: number;
  attachments: number;
  skipped: { meta: number; invalid: number; duplicate: number };
  totalBytes: number;
  conflicts: { count: number; sample: string[] };
  kindMismatch: { count: number; sample: string[] };
  brokenLinks: { count: number; sample: string[] };
  nonUtf8: { count: number; sample: string[] };
  tooLarge: { count: number; sample: string[] };
  datesPresent: boolean;
}

/** `vaults.import_status` (the job payload is snake_case by design). */
interface ImportJob {
  job_id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  stage: string;
  vault_id: string | null;
  processed: number;
  total: number;
  files: number;
  folders: number;
  attachments: number;
  skipped: number;
  conflicts: number;
  replaced: number;
  kept_both: number;
  non_utf8: number;
  too_large: number;
  written_paths: string[];
  written_more: boolean;
  rolled_back: boolean;
  error: string | null;
}

interface ExportResult {
  filename: string;
  bytes: number;
  files: number;
  folders: number;
  attachments: number;
  skipped: number;
  downloadUrl: string;
  expiresAt: number;
}

const vaultsQueryKey = ['vaults'] as const;
const tenantSettingsQueryKey = ['tenant-settings'] as const;

/** Total size the browser is willing to pack into a ZIP (server caps are lower
 * than the browser's memory here; above it the user packs the folder himself). */
const MAX_PACK_BYTES = 100 * 1024 * 1024;

// ── small shared pieces ─────────────────────────────────────────────────────

/** Per-row `Actions` menu; same behaviour as the users page menu (card U11),
 * its own class so the vaults page stays independent of users.css. */
interface RowMenuItem {
  id: string;
  label: string;
  danger?: boolean;
  onSelect: () => void;
}

function RowMenu({ items }: { items: RowMenuItem[] }): ReactElement {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      if (!wrapper.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div className="vaults-rowmenu" ref={wrapper}>
      <button
        type="button"
        className="vaults-rowmenu__trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((previous) => !previous)}
      >
        {t('settings:rowActions')}
      </button>
      {open && (
        <div className="vaults-rowmenu__list" role="menu">
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className={`vaults-rowmenu__item${item.danger === true ? ' vaults-rowmenu__item--danger' : ''}`}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** "Today, by Research agent" / "Dec 22, 2026, by Writing agent" per screen. */
function LastChange({
  at,
  author,
}: {
  at: string | null;
  author: string | null;
}): ReactElement | null {
  const { t, i18n } = useTranslation();
  if (at === null) {
    return null;
  }
  const date = new Date(at);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const stamp = sameDay
    ? new Intl.DateTimeFormat(i18n.language, { timeStyle: 'short' }).format(date)
    : new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium' }).format(date);
  const label = sameDay ? `${t('settings:vaults.today')}, ${stamp}` : stamp;
  return (
    <span>
      {author === null || author === ''
        ? label
        : t('settings:vaults.byAuthor', { date: label, author })}
    </span>
  );
}

/** Folder copy column (card V12): the instance-admin switch plus the last
 * visible state — last copy time, errors, overwritten foreign changes and
 * replaced names. */
function MirrorCell({
  state,
  busy,
  onToggle,
}: {
  state: MirrorState | null;
  busy: boolean;
  onToggle: (next: boolean) => void;
}): ReactElement {
  const { t, i18n } = useTranslation();
  const enabled = state?.enabled === true;
  let detail: ReactNode = null;
  if (enabled && state !== null) {
    const head =
      state.status === 'error'
        ? t('settings:vaults.mirrorError')
        : state.status === 'unreachable'
          ? t('settings:vaults.mirrorUnreachable')
          : state.lastCopyAt === null
            ? t('settings:vaults.mirrorWaiting')
            : t('settings:vaults.mirrorLast', {
                time: new Intl.DateTimeFormat(i18n.language, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                }).format(new Date(state.lastCopyAt)),
              });
    detail = (
      <span className={`vaults-mirror__state vaults-mirror__state--${state.status}`}>
        {head}
        {state.lastError !== null ? ` — ${state.lastError}` : ''}
        {state.foreignChanges > 0
          ? ` · ${t('settings:vaults.mirrorForeign', { n: state.foreignChanges })}`
          : ''}
        {state.replaced.length > 0
          ? ` · ${t('settings:vaults.mirrorReplaced', { n: state.replaced.length })}`
          : ''}
      </span>
    );
  }
  return (
    <span className="vaults-mirror">
      <input
        type="checkbox"
        className="vaults-mirror__switch"
        checked={enabled}
        disabled={busy}
        onChange={(event) => onToggle(event.target.checked)}
        aria-label={t('settings:vaults.mirrorSwitch')}
      />
      {detail}
    </span>
  );
}

/** Agents column: names of the users holding a role, more than three as "+n". */
function AgentNames({ agents }: { agents: OverviewRow['agents'] }): ReactElement {
  const { t } = useTranslation();
  if (agents.length === 0) {
    return <span className="mcp-table__muted">{t('settings:vaults.agentsNone')}</span>;
  }
  const shown = agents.slice(0, 3).map((agent) => agent.name);
  const rest = agents.length - shown.length;
  return (
    <span>
      {shown.join(', ')}
      {rest > 0 && (
        <span className="mcp-table__muted">{` ${t('settings:vaults.agentsMore', { n: rest })}`}</span>
      )}
    </span>
  );
}

/** Byte size for the pick label ("folder.zip (2.4 MB)"). */
function formatBytes(bytes: number): string {
  return new Intl.NumberFormat(undefined, {
    style: 'unit',
    unit: 'byte',
    unitDisplay: 'short',
    maximumFractionDigits: 1,
  }).format(bytes);
}

/** A labelled native select (the pattern of pages/users.tsx RoleSelect). */
function Choice({
  id,
  label,
  value,
  onChange,
  children,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
}): ReactElement {
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        className="vaults-select"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {children}
      </select>
    </div>
  );
}

// ── dialogs ─────────────────────────────────────────────────────────────────

/** "New vault" and "Rename" share this dialog: the name is the only field
 * (card V6 point 4); the key is derived by the server and never shown. */
function NameDialog({
  title,
  submitLabel,
  initialName,
  onClose,
  onDone,
}: {
  title: string;
  submitLabel: string;
  initialName: string;
  onClose: () => void;
  onDone: (name: string) => Promise<void>;
}): ReactElement {
  const { t } = useTranslation();
  const [name, setName] = useState(initialName);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (): Promise<void> => {
    const trimmed = name.trim();
    if (trimmed === '') {
      setError(t('common:fieldRequired'));
      return;
    }
    setPending(true);
    setError(null);
    try {
      await onDone(trimmed);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : String(cause));
      setPending(false);
    }
  };

  return (
    <FormDialog
      title={title}
      submitLabel={submitLabel}
      busyLabel={t('settings:vaults.busy')}
      canSubmit={name.trim() !== ''}
      pending={pending}
      error={error}
      onClose={onClose}
      onSubmit={() => void submit()}
      scrimClassName="dialog-scrim--users"
    >
      <TextField
        id="vault-name"
        label={t('settings:vaults.colName')}
        value={name}
        onChange={setName}
      />
    </FormDialog>
  );
}

/** Confirmation before a vault goes to the trash (card V6 point 3). */
function DeleteDialog({
  vault,
  onClose,
  onDone,
}: {
  vault: OverviewRow;
  onClose: () => void;
  onDone: () => Promise<void>;
}): ReactElement {
  const { t } = useTranslation();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <FormDialog
      title={t('settings:vaults.deleteTitle')}
      submitLabel={t('common:delete')}
      busyLabel={t('settings:vaults.busy')}
      canSubmit
      pending={pending}
      error={error}
      onClose={onClose}
      onSubmit={() => {
        setPending(true);
        void onDone().catch((cause: unknown) => {
          setError(cause instanceof ApiError ? cause.message : String(cause));
          setPending(false);
        });
      }}
      scrimClassName="dialog-scrim--users"
    >
      <p className="vaults-note">{t('settings:vaults.deleteNote', { name: vault.name })}</p>
    </FormDialog>
  );
}

/** "Manage access" (card V6 point 5): the grants of one vault, editable in
 * place, plus the add row. Every change goes straight to the permission
 * services, so there is nothing to save and the submit button only closes. */
function AccessDialog({
  vault,
  onClose,
  onChanged,
}: {
  vault: OverviewRow;
  onClose: () => void;
  onChanged: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [principal, setPrincipal] = useState('');
  const [role, setRole] = useState<VaultRole>('reader');

  const grants = useQuery({
    queryKey: ['permissions', 'vault', vault.id],
    queryFn: () => api<{ grants: GrantRow[] }>(`/api/permissions/vault/${vault.id}`),
    retry: false,
  });
  const members = useQuery({
    queryKey: ['admin', 'users'],
    queryFn: () => api<{ users: MemberRow[] }>('/api/admin/users'),
    retry: false,
  });
  const groups = useQuery({
    queryKey: ['admin', 'groups'],
    queryFn: () => api<{ groups: GroupRow[] }>('/api/admin/groups'),
    retry: false,
  });

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['permissions', 'vault', vault.id] });
    onChanged();
  };

  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setError(null);
    try {
      await action();
      refresh();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : String(cause));
    }
  };

  const roles: readonly VaultRole[] = ['admin', 'editor', 'reader'];
  const granted = grants.data?.grants ?? [];
  const candidates: { value: string; label: string }[] = [];
  for (const member of members.data?.users ?? []) {
    if (
      !granted.some((grant) => grant.principalType === 'user' && grant.principalId === member.id)
    ) {
      candidates.push({
        value: `user:${member.id}`,
        label: member.name === '' ? member.email : member.name,
      });
    }
  }
  for (const group of groups.data?.groups ?? []) {
    if (
      !granted.some((grant) => grant.principalType === 'group' && grant.principalId === group.id)
    ) {
      candidates.push({ value: `group:${group.id}`, label: group.name });
    }
  }

  return (
    <FormDialog
      title={`${t('settings:vaults.accessTitle')} — ${vault.name}`}
      submitLabel={t('settings:vaults.done')}
      canSubmit
      pending={false}
      error={error}
      onClose={onClose}
      onSubmit={onClose}
      scrimClassName="dialog-scrim--users"
    >
      {grants.isLoading ? (
        <LoadingNote />
      ) : granted.length === 0 ? (
        <p className="vaults-note">{t('settings:vaults.accessNone')}</p>
      ) : (
        <ul className="vaults-grants">
          {granted.map((grant) => (
            <li className="vaults-grants__row" key={`${grant.principalType}:${grant.principalId}`}>
              <span className="vaults-grants__name">{grant.principalName}</span>
              <select
                className="vaults-select vaults-grants__role"
                aria-label={`${t('settings:vaults.accessRole')} — ${grant.principalName}`}
                value={grant.role === 'none' ? 'reader' : grant.role}
                onChange={(event) =>
                  void run(() =>
                    api(`/api/permissions/vault/${vault.id}`, {
                      method: 'PUT',
                      body: {
                        principalType: grant.principalType,
                        principalId: grant.principalId,
                        role: event.target.value,
                      },
                    }),
                  )
                }
              >
                {roles.map((entry) => (
                  <option key={entry} value={entry}>
                    {entry === 'admin'
                      ? t('settings:vaults.roleAdmin')
                      : entry === 'editor'
                        ? t('settings:vaults.roleEditor')
                        : t('settings:vaults.roleReader')}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="vaults-grants__remove"
                onClick={() =>
                  void run(() =>
                    api(
                      `/api/permissions/vault/${vault.id}/${grant.principalType}/${grant.principalId}`,
                      { method: 'DELETE' },
                    ),
                  )
                }
              >
                {t('settings:vaults.accessRemove')}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="vaults-access__add">
        <Choice
          id="access-principal"
          label={t('settings:vaults.accessPrincipal')}
          value={principal}
          onChange={setPrincipal}
        >
          <option value="">{t('settings:vaults.accessPick')}</option>
          {candidates.map((candidate) => (
            <option key={candidate.value} value={candidate.value}>
              {candidate.label}
            </option>
          ))}
        </Choice>
        <Choice
          id="access-role"
          label={t('settings:vaults.accessRole')}
          value={role}
          onChange={(value) => setRole(value as VaultRole)}
        >
          {roles.map((entry) => (
            <option key={entry} value={entry}>
              {entry === 'admin'
                ? t('settings:vaults.roleAdmin')
                : entry === 'editor'
                  ? t('settings:vaults.roleEditor')
                  : t('settings:vaults.roleReader')}
            </option>
          ))}
        </Choice>
        <button
          type="button"
          className="vaults-btn"
          disabled={principal === ''}
          onClick={() => {
            const [type, id] = principal.split(':');
            void run(() =>
              api(`/api/permissions/vault/${vault.id}`, {
                method: 'PUT',
                body: { principalType: type, principalId: id, role },
              }),
            );
            setPrincipal('');
          }}
        >
          {t('settings:vaults.accessAdd')}
        </button>
      </div>
      <p className="vaults-note">{t('settings:vaults.accessHint')}</p>
    </FormDialog>
  );
}

/** "Import folder" (card V6 point 6): pick a ZIP or a folder, choose the target
 * and what happens to existing files, run the check, then start and follow the
 * job to its report. */
type ConflictMode = 'skip' | 'replace' | 'keep-both';

function ImportDialog({
  vaults,
  onClose,
  onChanged,
}: {
  vaults: OverviewRow[];
  onClose: () => void;
  onChanged: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const [file, setFile] = useState<File | null>(null);
  const [packing, setPacking] = useState(false);
  const [target, setTarget] = useState<string>('new');
  const [newName, setNewName] = useState('');
  const [conflict, setConflict] = useState<ConflictMode>('skip');
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const zipInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const job = useQuery({
    queryKey: [...vaultsQueryKey, 'import', jobId],
    queryFn: () => api<ImportJob>(`/api/vaults/import/${jobId ?? ''}`),
    enabled: jobId !== null,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === 'queued' || status === 'running' ? 1000 : false;
    },
  });

  // one refresh per job: the written files and the created vault belong to the
  // page behind this dialog
  const refreshed = useRef(false);
  useEffect(() => {
    const status = job.data?.status;
    if ((status === 'succeeded' || status === 'failed') && !refreshed.current) {
      refreshed.current = true;
      onChanged();
    }
  }, [job.data?.status, onChanged]);

  /** Both import endpoints are multipart with the file staged to a temp file,
   * so the route passes only the file part as input — every other field comes
   * from the query string (src/server/http/routes.ts merges params+query+file). */
  const targetQuery = (): string => {
    const query = new URLSearchParams();
    if (target !== 'new') {
      query.set('vaultId', target);
    } else if (newName.trim() !== '') {
      query.set('name', newName.trim());
    }
    query.set('conflict', conflict);
    return query.toString();
  };

  const form = (): FormData => {
    const data = new FormData();
    data.set('file', file as File);
    return data;
  };

  const pickZip = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const chosen = event.target.files?.[0];
    setCheck(null);
    setError(null);
    if (chosen !== undefined) {
      setFile(chosen);
    }
  };

  /** Folder pick: the browser packs the selection into a ZIP with fflate
   * (MIT, small — the license and size judgement of card V6 point 6). */
  const pickFolder = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const chosen = Array.from(event.target.files ?? []);
    setCheck(null);
    setError(null);
    if (chosen.length === 0) {
      return;
    }
    setPacking(true);
    try {
      const entries: Record<string, Uint8Array> = {};
      let total = 0;
      for (const entry of chosen) {
        total += entry.size;
        if (total > MAX_PACK_BYTES) {
          setError(t('settings:vaults.importTooLarge'));
          setPacking(false);
          return;
        }
        entries[entry.webkitRelativePath || entry.name] = new Uint8Array(await entry.arrayBuffer());
      }
      setFile(new File([packFolderZip(entries)], 'folder.zip', { type: 'application/zip' }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPacking(false);
    }
  };

  const runCheck = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      setCheck(await apiUpload<CheckResult>(`/api/vaults/import-check?${targetQuery()}`, form()));
    } catch (cause) {
      setCheck(null);
      setError(cause instanceof ApiError ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const startImport = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const started = await apiUpload<{ job_id: string }>(
        `/api/vaults/import?${targetQuery()}`,
        form(),
      );
      setJobId(started.job_id);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const status = job.data ?? null;
  const finished = status !== null && (status.status === 'succeeded' || status.status === 'failed');
  const running = jobId !== null && !finished;
  const readyToStart = check !== null && !running && !finished;
  const label =
    file === null
      ? t('settings:vaults.importPick')
      : t('settings:vaults.importPicked', { name: file.name, size: formatBytes(file.size) });

  return (
    <FormDialog
      title={t('settings:vaults.importTitle')}
      submitLabel={
        check === null
          ? t('settings:vaults.importCheck')
          : finished
            ? t('settings:vaults.done')
            : t('settings:vaults.importStart')
      }
      busyLabel={t('settings:vaults.busy')}
      canSubmit={
        check === null ? file !== null && !packing : readyToStart || (finished && !running)
      }
      pending={busy || running}
      error={
        error ??
        (status?.status === 'failed' ? (status.error ?? t('settings:vaults.importFailed')) : null)
      }
      onClose={onClose}
      onSubmit={() => {
        if (finished) {
          onClose();
          return;
        }
        void (check === null ? runCheck() : startImport());
      }}
      scrimClassName="dialog-scrim--users"
    >
      <div className="vaults-import__pick">
        <button type="button" className="vaults-btn" onClick={() => zipInput.current?.click()}>
          {t('settings:vaults.importPickZip')}
        </button>
        <button type="button" className="vaults-btn" onClick={() => folderInput.current?.click()}>
          {t('settings:vaults.importPickFolder')}
        </button>
        <span className="vaults-import__picked">{packing ? t('settings:vaults.busy') : label}</span>
      </div>
      <input
        ref={zipInput}
        className="vaults-import__input"
        type="file"
        accept=".zip,application/zip"
        onChange={(event) => void pickZip(event)}
      />
      <input
        ref={folderInput}
        className="vaults-import__input"
        type="file"
        multiple
        {...{ webkitdirectory: '', directory: '' }}
        onChange={(event) => void pickFolder(event)}
      />

      <div className="vaults-import__target">
        <Choice
          id="import-target"
          label={t('settings:vaults.importTarget')}
          value={target}
          onChange={setTarget}
        >
          <option value="new">{t('settings:vaults.importTargetNew')}</option>
          {vaults.map((vault) => (
            <option key={vault.id} value={vault.id}>
              {vault.name}
            </option>
          ))}
        </Choice>
        {target === 'new' && (
          <TextField
            id="import-new-name"
            label={t('settings:vaults.colName')}
            value={newName}
            onChange={setNewName}
            hint={t('settings:vaults.importNameHint')}
          />
        )}
        <Choice
          id="import-conflict"
          label={t('settings:vaults.importConflict')}
          value={conflict}
          onChange={(value) => setConflict(value as ConflictMode)}
        >
          <option value="skip">{t('settings:vaults.conflictSkip')}</option>
          <option value="replace">{t('settings:vaults.conflictReplace')}</option>
          <option value="keep-both">{t('settings:vaults.conflictKeepBoth')}</option>
        </Choice>
      </div>

      {check !== null && (
        <div className="vaults-import__check">
          <p className="vaults-note">
            {t('settings:vaults.checkSummary', {
              files: check.files,
              folders: check.folders,
              attachments: check.attachments,
            })}
          </p>
          <ul className="vaults-import__counts">
            <li>{t('settings:vaults.checkSkipped', { n: check.skipped.invalid })}</li>
            <li>{t('settings:vaults.checkConflicts', { n: check.conflicts.count })}</li>
            <li>{t('settings:vaults.checkBrokenLinks', { n: check.brokenLinks.count })}</li>
            <li>{t('settings:vaults.checkNonUtf8', { n: check.nonUtf8.count })}</li>
            <li>{t('settings:vaults.checkTooLarge', { n: check.tooLarge.count })}</li>
          </ul>
        </div>
      )}

      {status !== null && (
        <div className="vaults-import__progress" role="status">
          {!finished && (
            <p>
              {t('settings:vaults.importProgress', {
                processed: status.processed,
                total: status.total,
              })}
            </p>
          )}
          {finished && (
            <>
              <h3 className="vaults-import__report">{t('settings:vaults.importReport')}</h3>
              <ul className="vaults-import__counts">
                <li>{t('settings:vaults.reportFiles', { n: status.files })}</li>
                <li>{t('settings:vaults.reportFolders', { n: status.folders })}</li>
                <li>{t('settings:vaults.reportAttachments', { n: status.attachments })}</li>
                <li>{t('settings:vaults.reportSkipped', { n: status.skipped })}</li>
                <li>{t('settings:vaults.reportReplaced', { n: status.replaced })}</li>
                <li>{t('settings:vaults.reportKeptBoth', { n: status.kept_both })}</li>
                <li>{t('settings:vaults.reportNonUtf8', { n: status.non_utf8 })}</li>
                <li>{t('settings:vaults.reportTooLarge', { n: status.too_large })}</li>
              </ul>
              {status.rolled_back && (
                <p className="vaults-note">{t('settings:vaults.reportRolledBack')}</p>
              )}
              {status.written_paths.length > 0 && (
                <ul className="vaults-import__paths">
                  {status.written_paths.map((path) => (
                    <li key={path}>{path}</li>
                  ))}
                  {status.written_more && <li>{t('settings:vaults.reportMore')}</li>}
                </ul>
              )}
            </>
          )}
        </div>
      )}
    </FormDialog>
  );
}

// ── the page ────────────────────────────────────────────────────────────────

export function VaultsPage(): ReactElement | null {
  const { t } = useTranslation();
  const me = useAuthMe();
  const queryClient = useQueryClient();
  const pushToast = useToast();
  const isTenantAdmin = me.data?.tenant?.role === 'admin';
  // card V12: the folder copy switch is instance administration
  const isInstanceAdmin = me.data?.user.isInstanceAdmin === true;
  const tenantName = me.data?.tenant?.name ?? '';

  const [confirmingOff, setConfirmingOff] = useState(false);
  const [dialog, setDialog] = useState<
    | { kind: 'new' }
    | { kind: 'rename'; vault: OverviewRow }
    | { kind: 'delete'; vault: OverviewRow }
    | { kind: 'access'; vault: OverviewRow }
    | { kind: 'import' }
    | { kind: 'purge'; vault: TrashRow }
    | null
  >(null);

  const settings = useQuery({
    queryKey: tenantSettingsQueryKey,
    queryFn: () => api<{ settings: { vaultsEnabled?: boolean } }>('/api/tenant/settings'),
    enabled: isTenantAdmin,
    retry: false,
  });
  const enabled = settings.data?.settings.vaultsEnabled === true;

  const overview = useQuery({
    queryKey: [...vaultsQueryKey, 'overview'],
    queryFn: () => api<{ vaults: OverviewRow[]; mirrorAvailable: boolean }>('/api/vaults/overview'),
    enabled: isTenantAdmin && enabled,
    retry: false,
  });
  const trash = useQuery({
    queryKey: [...vaultsQueryKey, 'trash'],
    queryFn: () => api<{ vaults: TrashRow[] }>('/api/vaults/trash'),
    enabled: isTenantAdmin && enabled,
    retry: false,
  });

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: vaultsQueryKey });
  };
  const notify = (text: string): void => {
    pushToast({ text });
  };

  const setEnabled = useMutation({
    mutationFn: (next: boolean) =>
      api('/api/tenant/settings', { method: 'PUT', body: { vaultsEnabled: next } }),
    onSuccess: (_result, next) => {
      setConfirmingOff(false);
      void queryClient.invalidateQueries({ queryKey: tenantSettingsQueryKey });
      if (!next) {
        void queryClient.removeQueries({ queryKey: vaultsQueryKey });
      }
    },
  });

  const createVault = useMutation({
    mutationFn: (name: string) =>
      api<{ id: string; key: string; name: string }>('/api/vaults', {
        method: 'POST',
        body: { name },
      }),
    onSuccess: () => {
      setDialog(null);
      refresh();
      notify(t('settings:vaults.created'));
    },
  });

  const renameVault = useMutation({
    mutationFn: (input: { id: string; name: string }) =>
      api(`/api/vaults/${input.id}`, { method: 'PATCH', body: { name: input.name } }),
    onSuccess: () => {
      setDialog(null);
      refresh();
    },
  });

  const deleteVault = useMutation({
    mutationFn: (id: string) => api(`/api/vaults/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setDialog(null);
      refresh();
      notify(t('settings:vaults.movedToTrash'));
    },
  });

  const restoreVault = useMutation({
    mutationFn: (id: string) => api(`/api/vaults/${id}/restore`, { method: 'POST' }),
    onSuccess: () => {
      refresh();
      notify(t('settings:vaults.restored'));
    },
  });

  const purgeVault = useMutation({
    mutationFn: (id: string) => api(`/api/vaults/${id}/purge`, { method: 'POST' }),
    onSuccess: () => {
      setDialog(null);
      refresh();
    },
  });

  // card V12: per-vault folder copy switch (instance admins only)
  const setMirror = useMutation({
    mutationFn: (input: { id: string; enabled: boolean }) =>
      api('/api/vaults/mirror', {
        method: 'POST',
        body: { vault: input.id, enabled: input.enabled },
      }),
    onSuccess: () => {
      refresh();
    },
  });

  const exportVault = useMutation({
    mutationFn: async (vault: OverviewRow) => {
      const result = await api<ExportResult>('/api/vaults/export', {
        method: 'POST',
        body: { vault: vault.id, folderPath: '' },
      });
      // the service answers with an absolute URL (runtime.baseUrl); staying on
      // this origin keeps the session cookie on a plain same-origin request
      const url = result.downloadUrl.startsWith(window.location.origin)
        ? result.downloadUrl.slice(window.location.origin.length)
        : result.downloadUrl;
      const response = await fetch(url, { credentials: 'include' });
      if (!response.ok) {
        throw new ApiError(response.status, 'download_failed', response.statusText);
      }
      const blob = await response.blob();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = result.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(link.href);
      return result;
    },
    onSuccess: (result) => notify(t('settings:vaults.exportDone', { name: result.filename })),
  });

  if (me.isPending) {
    // the role decides what this page renders; guessing would flicker
    return <LoadingNote />;
  }
  if (!isTenantAdmin) {
    // the menu hides the entry for members; a direct URL still leaves the area
    return <Navigate to="/settings/appearance" replace />;
  }

  const rows = overview.data?.vaults ?? [];
  // card V12: the folder copy column is only visible when the instance has a
  // mirror directory configured and the viewer is an instance admin
  const showMirror = overview.data?.mirrorAvailable === true && isInstanceAdmin;
  const trashRows = trash.data?.vaults ?? [];
  // A failed purge keeps this dialog open (onSuccess closes it), so the reason
  // belongs inside it — the page-level ErrorNote below would sit behind the
  // scrim (finding from the V6 review, same route DeleteDialog takes).
  const purgeError = purgeVault.isError
    ? purgeVault.error instanceof ApiError
      ? purgeVault.error.message
      : String(purgeVault.error)
    : null;

  return (
    <>
      <div className="settings-page-title">
        <h1>{t('settings:vaults.title')}</h1>
        <p>{t('settings:vaults.intro')}</p>
      </div>
      {settings.isError && <ErrorNote error={settings.error} />}
      {setEnabled.isError && <ErrorNote error={setEnabled.error} />}
      {exportVault.isError && <ErrorNote error={exportVault.error} />}

      {confirmingOff ? (
        <section className="mcp-switch vaults-switch">
          <div className="mcp-switch__text vaults-switch__text">
            <h2 className="mcp-switch__title">
              {t('settings:vaults.switchTitle', { name: tenantName })}
            </h2>
            <p className="mcp-switch__hint vaults-switch__hint">
              {t('settings:vaults.confirmOff')}
            </p>
          </div>
          <div className="mcp-switch__confirm">
            <button
              type="button"
              className="token-danger"
              disabled={setEnabled.isPending}
              onClick={() => setEnabled.mutate(false)}
            >
              {t('settings:vaults.confirmOffAction')}
            </button>
            <button type="button" className="token-chip" onClick={() => setConfirmingOff(false)}>
              {t('common:cancel')}
            </button>
          </div>
        </section>
      ) : (
        <section className="mcp-switch vaults-switch">
          <div className="mcp-switch__text vaults-switch__text">
            <h2 className="mcp-switch__title">
              {t('settings:vaults.switchTitle', { name: tenantName })}
            </h2>
            <p className="mcp-switch__hint vaults-switch__hint">
              {t('settings:vaults.switchHint')}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label={t('settings:vaults.switchAria')}
            className="mcp-switch__button vaults-switch__button"
            disabled={setEnabled.isPending || settings.isLoading}
            onClick={() => {
              if (enabled) {
                setConfirmingOff(true);
              } else {
                setEnabled.mutate(true);
              }
            }}
          >
            <span className={`mcp-switch__track${enabled ? ' mcp-switch__track--on' : ''}`}>
              <span className="mcp-switch__knob" />
            </span>
            {enabled ? t('settings:vaults.stateOn') : t('settings:vaults.stateOff')}
          </button>
        </section>
      )}

      {enabled &&
        (overview.isLoading ? (
          <LoadingNote />
        ) : (
          <>
            {overview.isError && <ErrorNote error={overview.error} />}
            <section className="vaults-section">
              <div className="vaults-toolbar">
                <h2 className="token-section__label vaults-toolbar__label">
                  {t('settings:vaults.heading')}
                </h2>
                <button
                  type="button"
                  className="vaults-btn"
                  onClick={() => setDialog({ kind: 'import' })}
                >
                  {t('settings:vaults.importButton')}
                </button>
                <button
                  type="button"
                  className="vaults-btn vaults-btn--primary"
                  onClick={() => setDialog({ kind: 'new' })}
                >
                  {t('settings:vaults.newButton')}
                </button>
              </div>
              <div className="mcp-table__scroll">
                <table className="mcp-table vaults-table">
                  <thead>
                    <tr>
                      <th scope="col">{t('settings:vaults.colName')}</th>
                      <th scope="col">{t('settings:vaults.colFiles')}</th>
                      <th scope="col">{t('settings:vaults.colAgents')}</th>
                      <th scope="col">{t('settings:vaults.colLastChange')}</th>
                      {showMirror ? <th scope="col">{t('settings:vaults.colMirror')}</th> : null}
                      <th scope="col">{t('settings:rowActions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.length === 0 ? (
                      <tr>
                        <td colSpan={showMirror ? 6 : 5} className="mcp-table__muted">
                          {t('settings:vaults.empty')}
                        </td>
                      </tr>
                    ) : (
                      rows.map((vault) => (
                        <tr key={vault.id}>
                          <th scope="row">{vault.name}</th>
                          <td>{vault.fileCount}</td>
                          <td>
                            <AgentNames agents={vault.agents} />
                          </td>
                          <td>
                            <LastChange at={vault.lastChangeAt} author={vault.lastChangeByName} />
                          </td>
                          {showMirror ? (
                            <td>
                              <MirrorCell
                                state={vault.mirror}
                                busy={setMirror.isPending && setMirror.variables?.id === vault.id}
                                onToggle={(next) =>
                                  setMirror.mutate({ id: vault.id, enabled: next })
                                }
                              />
                            </td>
                          ) : null}
                          <td>
                            <RowMenu
                              items={[
                                {
                                  id: 'rename',
                                  label: t('settings:vaults.renameAction'),
                                  onSelect: () => setDialog({ kind: 'rename', vault }),
                                },
                                {
                                  id: 'access',
                                  label: t('settings:vaults.accessAction'),
                                  onSelect: () => setDialog({ kind: 'access', vault }),
                                },
                                {
                                  id: 'export',
                                  label: t('settings:vaults.exportAction'),
                                  onSelect: () => exportVault.mutate(vault),
                                },
                                {
                                  id: 'delete',
                                  label: t('settings:vaults.deleteAction'),
                                  danger: true,
                                  onSelect: () => setDialog({ kind: 'delete', vault }),
                                },
                              ]}
                            />
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {trashRows.length > 0 && (
              <section className="vaults-section">
                <h2 className="token-section__label">{t('settings:vaults.trashTitle')}</h2>
                <div className="mcp-table__scroll">
                  <table className="mcp-table vaults-table vaults-table--trash">
                    <thead>
                      <tr>
                        <th scope="col">{t('settings:vaults.colName')}</th>
                        <th scope="col">{t('settings:vaults.trashDeleted')}</th>
                        <th scope="col">{t('settings:rowActions')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {trashRows.map((vault) => (
                        <tr key={vault.id}>
                          <th scope="row">{vault.name}</th>
                          <td>
                            <LastChange
                              at={new Date(vault.deletedAt).toISOString()}
                              author={null}
                            />
                          </td>
                          <td>
                            <RowMenu
                              items={[
                                {
                                  id: 'restore',
                                  label: t('settings:vaults.trashRestore'),
                                  onSelect: () => restoreVault.mutate(vault.id),
                                },
                                {
                                  id: 'purge',
                                  label: t('settings:vaults.trashPurge'),
                                  danger: true,
                                  onSelect: () => setDialog({ kind: 'purge', vault }),
                                },
                              ]}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </>
        ))}

      {createVault.isError && <ErrorNote error={createVault.error} />}
      {renameVault.isError && <ErrorNote error={renameVault.error} />}
      {deleteVault.isError && <ErrorNote error={deleteVault.error} />}
      {restoreVault.isError && <ErrorNote error={restoreVault.error} />}
      {purgeVault.isError && <ErrorNote error={purgeVault.error} />}

      {dialog?.kind === 'new' && (
        <NameDialog
          title={t('settings:vaults.newTitle')}
          submitLabel={t('settings:vaults.createAction')}
          initialName=""
          onClose={() => setDialog(null)}
          onDone={async (name) => {
            await createVault.mutateAsync(name);
          }}
        />
      )}
      {dialog?.kind === 'rename' && (
        <NameDialog
          title={t('settings:vaults.renameTitle')}
          submitLabel={t('settings:vaults.renameAction')}
          initialName={dialog.vault.name}
          onClose={() => setDialog(null)}
          onDone={async (name) => {
            await renameVault.mutateAsync({ id: dialog.vault.id, name });
          }}
        />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteDialog
          vault={dialog.vault}
          onClose={() => setDialog(null)}
          onDone={async () => {
            await deleteVault.mutateAsync(dialog.vault.id);
          }}
        />
      )}
      {dialog?.kind === 'access' && (
        <AccessDialog vault={dialog.vault} onClose={() => setDialog(null)} onChanged={refresh} />
      )}
      {dialog?.kind === 'import' && (
        <ImportDialog vaults={rows} onClose={() => setDialog(null)} onChanged={refresh} />
      )}
      {dialog?.kind === 'purge' && (
        <FormDialog
          title={t('settings:vaults.trashPurgeTitle')}
          submitLabel={t('settings:vaults.trashPurge')}
          busyLabel={t('settings:vaults.busy')}
          canSubmit
          pending={purgeVault.isPending}
          error={purgeError}
          onClose={() => setDialog(null)}
          onSubmit={() => purgeVault.mutate(dialog.vault.id)}
          scrimClassName="dialog-scrim--users"
        >
          <p className="vaults-note">
            {t('settings:vaults.trashPurgeNote', { name: dialog.vault.name })}
          </p>
        </FormDialog>
      )}
    </>
  );
}
