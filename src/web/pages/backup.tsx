/**
 * Settings page «Backup» (card BR3, spec 11 section 11) — the only app-wide
 * backup/restore UI. One selected scope drives both halves: download an
 * archive of it, or upload an archive and replace it. Everything speaks
 * through the REST endpoints of BR1/BR2; the page itself performs no
 * permission math — `backup.access` decides menu visibility and selectable
 * rows, and every action re-checks the spec-11 section-6 gate server-side.
 *
 * The picker is deliberately a lightweight tree (spec 10): the current
 * tenant's spaces → projects → books, children loaded lazily on
 * expand, rows selectable by a single mouse click. Instance admins get the
 * «Entire instance» row on top; the tenant row is selectable for tenant
 * admins; rows without the admin role are visible but inert.
 */
import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ApiError, api, apiUpload } from '../api/client';
import { useBackupAccess, useBooks, useSpaces, useProjects } from '../api/queries';
import type {
  BackupAccessResponse,
  BackupScopeType,
  BackupValidateResponse,
  RestoreJobResponse,
} from '../api/types';
import { ErrorNote, LoadingNote } from './shared';

/** A selected scope; `path` is the human-readable chain tenant → … → node
 * (the instance row contributes its translated label as the single item). */
interface PickedScope {
  type: BackupScopeType;
  id: string | null;
  path: string[];
}

function pickedKey(scope: PickedScope): string {
  return `${scope.type}:${scope.id ?? '-'}`;
}

/** Reads a response body fully, reporting progress while it streams.
 * Browsers give `response.body`; jsdom and some proxies do not, in which
 * case the single-shot arrayBuffer path is taken instead. */
async function readBodyBytes(
  response: Response,
  onProgress: (received: number) => void,
): Promise<Blob> {
  const reader = response.body?.getReader?.();
  if (reader === undefined) {
    const buffer = await response.arrayBuffer();
    onProgress(buffer.byteLength);
    return new Blob([buffer], { type: 'application/zip' });
  }
  const chunks: BlobPart[] = [];
  let received = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done === true) {
      break;
    }
    chunks.push(step.value);
    received += step.value.byteLength;
    onProgress(received);
  }
  return new Blob(chunks, { type: 'application/zip' });
}

function fileNameFromDisposition(header: string | null): string | null {
  const match = header !== null ? /filename="?([^";]+)"?/.exec(header) : null;
  return match?.[1] ?? null;
}

// --- scope picker -----------------------------------------------------------

const CARET = '⌄';

interface ScopeTreeProps {
  access: BackupAccessResponse;
  selected: string | null;
  onPick: (scope: PickedScope) => void;
}

/** Row state: whether a selectable row is chosen, inert, or expandable. */
function useSelectable(access: BackupAccessResponse) {
  const allowed = new Set(access.nodes.map((node) => `${node.type}:${node.id}`));
  return (type: BackupScopeType, id: string | null): boolean =>
    access.all || (id !== null && allowed.has(`${type}:${id}`));
}

/** Human path prefix of a node selection: the tenant row when one exists. */
function pickPrefix(access: BackupAccessResponse, ...names: string[]): string[] {
  const tenant = access.tenant_id !== null ? [access.tenant_name ?? ''] : [];
  return [...tenant, ...names];
}

interface TreeRowProps {
  level: number;
  name: string;
  hasChildren: boolean;
  expanded: boolean;
  selectable: boolean;
  selected: boolean;
  onToggle: () => void;
  onSelect: () => void;
}

function TreeRow(props: TreeRowProps) {
  const { t } = useTranslation();
  const { level, name, hasChildren, expanded, selectable, selected, onToggle, onSelect } = props;
  return (
    <div
      className={`backup-row backup-row--level-${level}${selected ? ' is-selected' : ''}`}
      style={{ paddingLeft: `${(level - 1) * 20}px` }}
    >
      {hasChildren ? (
        <button
          type="button"
          className="backup-row__caret"
          aria-expanded={expanded}
          aria-label={t(expanded ? 'settings:backupCollapse' : 'settings:backupExpand', {
            name,
          })}
          onClick={onToggle}
        >
          <span className={`backup-caret${expanded ? ' is-open' : ''}`}>{CARET}</span>
        </button>
      ) : (
        <span className="backup-row__caret is-leaf" aria-hidden="true" />
      )}
      {selectable ? (
        <button
          type="button"
          className="backup-row__select"
          aria-pressed={selected}
          onClick={onSelect}
        >
          {name}
        </button>
      ) : (
        <span className="backup-row__name" title={name}>
          {name}
        </span>
      )}
    </div>
  );
}

/** One space row with lazily loaded projects and books. */
function SpaceRow({
  spaceId,
  spaceName,
  level,
  access,
  selected,
  onPick,
}: {
  spaceId: string;
  spaceName: string;
  level: number;
  access: BackupAccessResponse;
  selected: string | null;
  onPick: (scope: PickedScope) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const projects = useProjects(expanded ? spaceId : undefined);
  const selectable = useSelectable(access)('space', spaceId);
  return (
    <>
      <TreeRow
        level={level}
        name={spaceName}
        hasChildren
        expanded={expanded}
        selectable={selectable}
        selected={selected === `space:${spaceId}`}
        onToggle={() => setExpanded((open) => !open)}
        onSelect={() => onPick({ type: 'space', id: spaceId, path: pickPrefix(access, spaceName) })}
      />
      {expanded &&
        projects.data?.map((project) => (
          <ProjectRow
            key={project.id}
            projectId={project.id}
            projectName={project.name}
            spaceName={spaceName}
            level={level + 1}
            access={access}
            selected={selected}
            onPick={onPick}
          />
        ))}
    </>
  );
}

function ProjectRow(props: {
  projectId: string;
  projectName: string;
  spaceName: string;
  level: number;
  access: BackupAccessResponse;
  selected: string | null;
  onPick: (scope: PickedScope) => void;
}) {
  const { projectId, projectName, spaceName, level, access, selected, onPick } = props;
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const books = useBooks(expanded ? projectId : undefined);
  const selectable = useSelectable(access)('project', projectId);
  const path = [...pickPrefix(access, spaceName), projectName];
  return (
    <>
      <TreeRow
        level={level}
        name={projectName}
        hasChildren
        expanded={expanded}
        selectable={selectable}
        selected={selected === `project:${projectId}`}
        onToggle={() => setExpanded((open) => !open)}
        onSelect={() => onPick({ type: 'project', id: projectId, path })}
      />
      {expanded && books.isPending && <p className="backup-hint">{t('common:loading')}</p>}
      {expanded &&
        books.data?.map((book) => (
          <BookRow
            key={book.id}
            bookId={book.id}
            bookName={book.name}
            level={level + 1}
            access={access}
            selected={selected}
            path={[...path, book.name]}
            onPick={onPick}
          />
        ))}
    </>
  );
}

function BookRow(props: {
  bookId: string;
  bookName: string;
  level: number;
  path: string[];
  access: BackupAccessResponse;
  selected: string | null;
  onPick: (scope: PickedScope) => void;
}) {
  const { bookId, bookName, level, path, access, selected, onPick } = props;
  const selectable = useSelectable(access)('book', bookId);
  return (
    <TreeRow
      level={level}
      name={bookName}
      hasChildren={false}
      expanded={false}
      selectable={selectable}
      selected={selected === `book:${bookId}`}
      onToggle={() => undefined}
      onSelect={() => onPick({ type: 'book', id: bookId, path })}
    />
  );
}

function ScopeTree({ access, selected, onPick }: ScopeTreeProps) {
  const { t } = useTranslation();
  const spaces = useSpaces();
  const tenantName = access.tenant_name ?? '';
  const tenantSelectable = useSelectable(access)('tenant', access.tenant_id);
  return (
    <div className="backup-tree" role="group" aria-label={t('settings:backupScopeTitle')}>
      {access.instance && (
        <TreeRow
          level={1}
          name={t('settings:backupScopeInstance')}
          hasChildren={false}
          expanded={false}
          selectable
          selected={selected === 'instance:-'}
          onToggle={() => undefined}
          onSelect={() =>
            onPick({ type: 'instance', id: null, path: [t('settings:backupScopeInstance')] })
          }
        />
      )}
      {access.tenant_id !== null && (
        <>
          <TreeRow
            level={1}
            name={tenantName}
            hasChildren
            expanded
            selectable={tenantSelectable}
            selected={selected === `tenant:${access.tenant_id}`}
            onToggle={() => undefined}
            onSelect={() => onPick({ type: 'tenant', id: access.tenant_id, path: [tenantName] })}
          />
          {spaces.isPending && <p className="backup-hint">{t('common:loading')}</p>}
          {spaces.data?.map((space) => (
            <SpaceRow
              key={space.id}
              spaceId={space.id}
              spaceName={space.name}
              level={2}
              access={access}
              selected={selected}
              onPick={onPick}
            />
          ))}
          {(access.vaults ?? []).map((vault) => (
            <TreeRow
              key={`vault-${vault.id}`}
              level={2}
              name={vault.name}
              hasChildren={false}
              expanded={false}
              selectable
              selected={selected === `vault:${vault.id}`}
              onToggle={() => undefined}
              onSelect={() =>
                onPick({ type: 'vault', id: vault.id, path: pickPrefix(access, vault.name) })
              }
            />
          ))}
        </>
      )}
    </div>
  );
}

// --- export -----------------------------------------------------------------

function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const formatted = new Intl.NumberFormat(undefined, {
    maximumFractionDigits: unit === 0 ? 0 : 1,
  }).format(value);
  return `${formatted} ${units[unit]}`;
}

type ExportPhase =
  | { kind: 'idle' }
  | { kind: 'running'; bytes: number }
  | { kind: 'done'; file: string }
  | { kind: 'error'; error: unknown };

function ExportPanel({ scope }: { scope: PickedScope }) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<ExportPhase>({ kind: 'idle' });
  const pathLabel = scope.path.join(' › ');

  async function download() {
    setPhase({ kind: 'running', bytes: 0 });
    try {
      const params = new URLSearchParams({ scope_type: scope.type });
      if (scope.id !== null) {
        params.set('scope_id', scope.id);
      }
      const response = await fetch(`/api/backup/export?${params.toString()}`, {
        credentials: 'include',
      });
      if (!response.ok) {
        // Same envelope mapping as the shared api() helper would do; the
        // export answers with a stream, so the helper is not usable here.
        const envelope = (await response.json().catch(() => ({}))) as {
          error?: { code?: string; message?: string };
        };
        throw new ApiError(
          response.status,
          envelope.error?.code ?? 'http_error',
          envelope.error?.message ?? response.statusText,
        );
      }
      const fileName =
        fileNameFromDisposition(response.headers.get('content-disposition')) ?? 'moniki-backup.zip';
      const blob = await readBodyBytes(response, (bytes) => setPhase({ kind: 'running', bytes }));
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setPhase({ kind: 'done', file: fileName });
    } catch (error) {
      setPhase({ kind: 'error', error });
    }
  }

  return (
    <section className="backup-card">
      <h2 className="settings-section__label">{t('settings:backupExportTitle')}</h2>
      <p className="backup-target">{pathLabel}</p>
      <button
        type="button"
        className="backup-primary"
        onClick={() => void download()}
        disabled={phase.kind === 'running'}
      >
        {t('settings:backupDownload')}
      </button>
      <p className="backup-hint">{t('settings:backupHashNote')}</p>
      {phase.kind === 'running' && (
        <div className="backup-progress" role="status">
          <span className="backup-progress__bar" aria-hidden="true" />
          <span>{t('settings:backupDownloading', { size: formatBytes(phase.bytes) })}</span>
        </div>
      )}
      {phase.kind === 'done' && (
        <p role="status">{t('settings:backupSaved', { file: phase.file })}</p>
      )}
      {phase.kind === 'error' && <ErrorNote error={phase.error} />}
    </section>
  );
}

// --- restore ----------------------------------------------------------------

const JOB_POLL_MS = 1000;

// i18n-keys: settings:backupExpand settings:backupCollapse settings:backupStage.starting settings:backupStage.validating settings:backupStage.backing_up settings:backupStage.replacing settings:backupStage.finalizing settings:backupStage.done settings:backupEntity.tenants settings:backupEntity.spaces settings:backupEntity.projects settings:backupEntity.books settings:backupEntity.chapters settings:backupEntity.pages settings:backupEntity.page_versions settings:backupEntity.comments settings:backupEntity.attachments settings:backupEntity.users settings:backupEntity.tenant_members settings:backupEntity.groups settings:backupEntity.group_members settings:backupEntity.permissions settings:backupEntity.users_created settings:backupEntity.groups_created
function entityLabel(key: string, t: (key: string) => string): string {
  return t(`settings:backupEntity.${key}`);
}

function stageLabel(stage: string, t: (key: string) => string): string {
  return t(`settings:backupStage.${stage}`);
}

function CountList({ counts }: { counts: Record<string, number> }) {
  const { t } = useTranslation();
  return (
    <ul className="backup-counts">
      {Object.entries(counts).map(([key, value]) => (
        <li key={key}>
          <span>{entityLabel(key, t)}</span>
          <span>{new Intl.NumberFormat().format(value)}</span>
        </li>
      ))}
    </ul>
  );
}

type RestorePhase =
  | { kind: 'idle' }
  | { kind: 'validating' }
  | { kind: 'ready'; result: BackupValidateResponse }
  | { kind: 'validateError'; error: unknown }
  | { kind: 'starting' }
  | { kind: 'running'; job: RestoreJobResponse }
  | { kind: 'startError'; error: unknown }
  | { kind: 'done'; job: RestoreJobResponse }
  | { kind: 'failed'; job: RestoreJobResponse };

/** The persisted job error is `code: message`; known codes map onto the
 * plain-word translations (spec 11 section 11 point 5). */
const JOB_ERROR_KEYS: Record<string, string> = {
  restore_parent_missing: 'errors:restoreParentMissing',
  restore_busy: 'errors:restoreBusy',
};

function failureText(error: string, t: (key: string) => string): string {
  const cut = error.indexOf(': ');
  const code = cut > 0 ? error.slice(0, cut) : error;
  const key = JOB_ERROR_KEYS[code];
  if (key !== undefined) {
    return t(key);
  }
  return cut > 0 ? error.slice(cut + 2) : error;
}

function plainValidationMessages(error: unknown): string[] {
  if (!(error instanceof ApiError) || !Array.isArray(error.details)) {
    return [];
  }
  return error.details
    .filter(
      (entry): entry is { path: string; message: string } =>
        typeof entry === 'object' &&
        entry !== null &&
        'message' in entry &&
        typeof (entry as { message: unknown }).message === 'string',
    )
    .map((entry) => entry.message);
}

function RestorePanel({ scope }: { scope: PickedScope }) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<RestorePhase>({ kind: 'idle' });
  const [confirmText, setConfirmText] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  // Stable identity (unlike the useInvalidateContent callback) so the
  // polling effect restarts only when the job changes.
  const queryClient = useQueryClient();
  const pathLabel = scope.path.join(' › ');

  async function validateFile(file: File) {
    setPhase({ kind: 'validating' });
    setConfirmText('');
    try {
      const params = new URLSearchParams({ scope_type: scope.type });
      if (scope.id !== null) {
        params.set('scope_id', scope.id);
      }
      const form = new FormData();
      form.set('file', file);
      const result = await apiUpload<BackupValidateResponse>(
        `/api/backup/validate?${params.toString()}`,
        form,
      );
      setPhase({ kind: 'ready', result });
    } catch (error) {
      setPhase({ kind: 'validateError', error });
    }
  }

  function onFilePick(file: File | undefined) {
    if (file !== undefined) {
      void validateFile(file);
    }
  }

  // Polling effect: one chain per started job, stopping at a final state.
  useEffect(() => {
    if (jobId === null) {
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const job = await api<RestoreJobResponse>(`/api/backup/restore/${jobId}`);
        if (cancelled) {
          return;
        }
        if (job.status === 'succeeded') {
          // The restored subtree replaced ids wholesale — drop every
          // content cache so open views refetch (spec 11 section 7 point 7).
          for (const key of [
            'tree',
            'spaces',
            'space',
            'projects',
            'project',
            'books',
            'book',
            'chapter',
            'page',
          ] as const) {
            void queryClient.invalidateQueries({ queryKey: [key] });
          }
          setPhase({ kind: 'done', job });
          return;
        }
        if (job.status === 'failed') {
          setPhase({ kind: 'failed', job });
          return;
        }
        setPhase({ kind: 'running', job });
      } catch (error) {
        if (!cancelled) {
          setPhase({ kind: 'startError', error });
        }
        return;
      }
      timer = setTimeout(() => void poll(), JOB_POLL_MS);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    };
  }, [jobId, queryClient]);

  async function startRestore(uploadId: string, confirm: string) {
    setPhase({ kind: 'starting' });
    try {
      const started = await api<{ job_id: string }>('/api/backup/restore', {
        method: 'POST',
        body: { upload_id: uploadId, scope_type: scope.type, scope_id: scope.id, confirm },
      });
      setJobId(started.job_id);
    } catch (error) {
      setPhase({ kind: 'startError', error });
    }
  }

  return (
    <section className="backup-card">
      <h2 className="settings-section__label">{t('settings:backupRestoreTitle')}</h2>
      <p className="backup-target">{pathLabel}</p>
      {(phase.kind === 'idle' || phase.kind === 'validateError') && (
        <>
          <div
            className={`backup-drop${dragOver ? ' is-over' : ''}`}
            onDragOver={(event) => {
              event.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragOver(false);
              onFilePick(event.dataTransfer.files[0]);
            }}
          >
            <p>{t('settings:backupDrop')}</p>
            <label className="backup-file-button">
              <input
                type="file"
                accept=".zip,application/zip"
                onChange={(event) => onFilePick(event.target.files?.[0])}
              />
              <span>{t('settings:backupChoose')}</span>
            </label>
          </div>
          {phase.kind === 'validateError' && (
            <>
              {plainValidationMessages(phase.error).length > 0 ? (
                <div className="backup-errors" role="alert">
                  {plainValidationMessages(phase.error).map((message) => (
                    <p key={message}>{message}</p>
                  ))}
                </div>
              ) : (
                <ErrorNote error={phase.error} />
              )}
            </>
          )}
        </>
      )}
      {phase.kind === 'validating' && <p role="status">{t('settings:backupValidating')}</p>}
      {phase.kind === 'ready' && (
        <div className="backup-summary">
          <p>
            {phase.result.filename} —{' '}
            {new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
              new Date(phase.result.summary.created_at),
            )}
          </p>
          <p>
            {t('settings:backupFormatVersion', { version: phase.result.summary.format_version })}
            {' — '}
            {t('settings:backupMonikiVersion', { version: phase.result.summary.moniki_version })}
          </p>
          <CountList
            counts={{
              ...phase.result.summary.entities,
              attachments: phase.result.summary.attachment_files,
            }}
          />
          <p>
            {t('settings:backupAttachmentSize', {
              size: formatBytes(phase.result.summary.attachment_bytes),
            })}
          </p>
          <p className="backup-warning">
            {t('settings:backupReplaceWarning', { path: pathLabel })}
          </p>
          {phase.result.replacement.parent_missing && (
            <p className="backup-warning is-error">{t('settings:backupParentMissing')}</p>
          )}
          {(() => {
            const expected = phase.result.replacement.target_name ?? 'instance';
            const ready = confirmText === expected && !phase.result.replacement.parent_missing;
            return (
              <div className="backup-confirm">
                <label>
                  {t('settings:backupConfirmLabel', { name: expected })}
                  <input
                    type="text"
                    value={confirmText}
                    placeholder={expected}
                    onChange={(event) => setConfirmText(event.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="backup-primary is-danger"
                  disabled={!ready}
                  onClick={() => void startRestore(phase.result.upload_id, confirmText)}
                >
                  {t('settings:backupRestoreButton')}
                </button>
                <button
                  type="button"
                  className="backup-secondary"
                  onClick={() => setPhase({ kind: 'idle' })}
                >
                  {t('settings:backupCancel')}
                </button>
              </div>
            );
          })()}
        </div>
      )}
      {(phase.kind === 'starting' || phase.kind === 'running') && (
        <p role="status" className="backup-running">
          {phase.kind === 'running'
            ? stageLabel(phase.job.stage, t)
            : t('settings:backupStage.starting')}
        </p>
      )}
      {phase.kind === 'startError' && <ErrorNote error={phase.error} />}
      {phase.kind === 'done' && (
        <div className="backup-result is-ok" role="status">
          <p>{t('settings:backupDoneTitle')}</p>
          {phase.job.counts !== null && <CountList counts={phase.job.counts} />}
          {phase.job.pre_restore_path !== null && (
            <p>{t('settings:backupPreRestoreNote', { path: phase.job.pre_restore_path })}</p>
          )}
          <button
            type="button"
            className="backup-secondary"
            onClick={() => setPhase({ kind: 'idle' })}
          >
            {t('settings:backupAnother')}
          </button>
        </div>
      )}
      {phase.kind === 'failed' && (
        <div className="backup-result is-failed" role="alert">
          <p>{t('settings:backupFailedTitle')}</p>
          {phase.job.error !== null && <p>{failureText(phase.job.error, t)}</p>}
          <button
            type="button"
            className="backup-secondary"
            onClick={() => setPhase({ kind: 'idle' })}
          >
            {t('settings:backupAnother')}
          </button>
        </div>
      )}
    </section>
  );
}

// --- page -------------------------------------------------------------------

export function BackupPage() {
  const { t } = useTranslation();
  const access = useBackupAccess();
  const [picked, setPicked] = useState<PickedScope | null>(null);
  if (access.isPending) {
    return <LoadingNote />;
  }
  if (access.isError || access.data === undefined) {
    return <ErrorNote error={access.error} />;
  }
  const data = access.data;
  // Card V11: administering a single vault is enough to back something up.
  const canBackup =
    data.instance || data.tenant || data.nodes.length > 0 || (data.vaults?.length ?? 0) > 0;
  const key = picked !== null ? pickedKey(picked) : 'none';
  return (
    <>
      <div className="settings-page-title">
        <h1>{t('settings:backup')}</h1>
        <p>{t('settings:backupSub')}</p>
      </div>
      {!canBackup && <p>{t('settings:backupNoAccess')}</p>}
      {canBackup && (
        <>
          <section className="backup-card">
            <h2 className="settings-section__label">{t('settings:backupScopeTitle')}</h2>
            <ScopeTree
              access={data}
              selected={picked !== null ? pickedKey(picked) : null}
              onPick={setPicked}
            />
            {picked === null && <p className="backup-hint">{t('settings:backupPickScope')}</p>}
          </section>
          {picked !== null && <ExportPanel key={`export-${key}`} scope={picked} />}
          {picked !== null && <RestorePanel key={`restore-${key}`} scope={picked} />}
        </>
      )}
    </>
  );
}
