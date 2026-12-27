import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Navigate } from 'react-router';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { useAuthMe } from '../auth';
import { FormDialog, TextField } from '../components/Dialog';
import { ErrorNote } from './shared';

/**
 * Page "Users and groups" (card U12, Admin.dc.html; dialog style from the
 * Tenants screen): tenant members and open invitations in one table, the
 * invitation link of card U11 shown exactly once, and the group services of
 * card 11c behind the groups tab. All four admin services require the
 * `tenantAdmin` action, so a non-admin is redirected away before any request
 * is made. The data model exposes no deactivation flag and no per-user
 * activity timestamp, so the status column shows Active/Invited and the
 * "Last active" column the design placeholder. API tokens would need the
 * token rows of other users (`tokens.list` answers the caller's own tokens
 * only), so the table leaves them out as the card allows.
 */

interface MemberRow {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'user';
  /** NULL = no personal language choice (card E2); the cell stays empty. */
  locale: string | null;
}

interface InvitationRow {
  id: string;
  email: string;
  role: 'admin' | 'user';
  createdAt: string;
  expiresAt: string;
}

interface GroupRow {
  id: string;
  name: string;
  memberCount: number;
}

interface GroupMemberRow {
  id: string;
  email: string;
  name: string;
}

interface InvitationCreated {
  id: string;
  email: string;
  role: 'admin' | 'user';
  url: string;
  expiresAt: string;
}

/** One table row: a tenant member or an open invitation (a person without a
 * member row yet — the e-mail is all the invitation service exposes). */
interface UserRow {
  key: string;
  kind: 'member' | 'invitation';
  /** Member id (members) or invitation id (invitations) for the row menu. */
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'user';
  groups: string[];
}

/** Typographic placeholder for "no value" (Admin.dc.html renders it for the
 * invited row's last activity too) — not prose, so no locale key. */
const DASH = '–';

/** Avatar initials: first letters of the first two words; an invited
 * person's local part ("sara.keller@…") splits the same way. */
export function initials(name: string): string {
  const words = name.split(/[\s._-]+/).filter((word) => word.length > 0);
  const letters = (words[0]?.[0] ?? '') + (words[1]?.[0] ?? '');
  return letters.toUpperCase();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Small dropdown menu for the row actions (the screen's Tenants pattern:
 * one outline button in a right-aligned cell). Escape and outside clicks
 * close it; each item triggers a dialog or a service call. */
interface RowMenuItem {
  id: string;
  label: string;
  danger?: boolean;
  onSelect: () => void;
}

function RowMenu({ items }: { items: RowMenuItem[] }) {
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
    <div className="users-rowmenu" ref={wrapper}>
      <button
        type="button"
        className="users-rowmenu__trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((previous) => !previous)}
      >
        {t('settings:rowActions')}
      </button>
      {open && (
        <div className="users-rowmenu__list" role="menu">
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className={`users-rowmenu__item${item.danger === true ? ' users-rowmenu__item--danger' : ''}`}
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

/** The role select shared by the invite and the change-role dialog. */
function RoleSelect({
  id,
  value,
  onChange,
}: {
  id: string;
  value: 'admin' | 'user';
  onChange: (role: 'admin' | 'user') => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {t('settings:colRole')}
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value === 'admin' ? 'admin' : 'user')}
      >
        <option value="user">{t('settings:roleUser')}</option>
        <option value="admin">{t('settings:roleAdmin')}</option>
      </select>
    </div>
  );
}

/** "Invite user" dialog (Tenants.dc.html dialog pattern, card U11 services):
 * e-mail plus role, then the one-time link with the copy button — the token
 * exists only in this dialog state, closing it loses the link for good. */
function InviteDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'admin' | 'user'>('user');
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const invite = useMutation({
    mutationFn: () =>
      api<InvitationCreated>('/api/admin/invitations', {
        method: 'POST',
        body: { email: email.trim(), role },
      }),
    onSuccess: (created) => setLink(created.url),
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

  return (
    <FormDialog
      title={t('settings:inviteUserAction')}
      scrimClassName="dialog-scrim--users"
      submitLabel={link === null ? t('settings:inviteSend') : t('settings:done')}
      busyLabel={t('settings:inviting')}
      canSubmit={link !== null || email.trim() !== ''}
      pending={invite.isPending}
      error={invite.isError ? errorMessage(invite.error) : null}
      onClose={onClose}
      onSubmit={() => {
        if (link === null) {
          invite.mutate();
        } else {
          onDone();
        }
      }}
    >
      {link === null ? (
        <>
          <div className="field">
            <label className="field__label" htmlFor="invite-email">
              {t('auth:emailLabel')}
            </label>
            <input
              id="invite-email"
              type="email"
              value={email}
              autoComplete="off"
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <RoleSelect id="invite-role" value={role} onChange={setRole} />
        </>
      ) : (
        <div className="field">
          <span className="field__label">{t('settings:inviteLink')}</span>
          <div className="users-invite-link">
            <input readOnly value={link} aria-label={t('settings:inviteLink')} />
            <button type="button" className="users-copy" onClick={copy}>
              {copied ? t('settings:copied') : t('settings:copy')}
            </button>
          </div>
          <span className="field__hint">{t('settings:inviteHint')}</span>
        </div>
      )}
    </FormDialog>
  );
}

/** "Change role" dialog: the same select, applied through `users.setRole`. */
function RoleDialog({
  target,
  onClose,
  onDone,
}: {
  target: { id: string; name: string; role: 'admin' | 'user' };
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [role, setRole] = useState<'admin' | 'user'>(target.role);
  const save = useMutation({
    mutationFn: () =>
      api<MemberRow>(`/api/admin/users/${target.id}/role`, { method: 'PUT', body: { role } }),
    onSuccess: () => onDone(),
  });
  return (
    <FormDialog
      title={t('settings:changeRole')}
      scrimClassName="dialog-scrim--users"
      submitLabel={t('settings:save')}
      canSubmit
      pending={save.isPending}
      error={save.isError ? errorMessage(save.error) : null}
      onClose={onClose}
      onSubmit={() => save.mutate()}
    >
      <RoleSelect id="role-change-select" value={role} onChange={setRole} />
    </FormDialog>
  );
}

/** "Groups" row action: one checkbox per tenant group; submit writes the
 * difference through `groups.addMember`/`groups.removeMember`. */
function GroupsDialog({
  target,
  groups,
  initialGroupIds,
  onClose,
  onDone,
}: {
  target: { id: string; name: string };
  groups: GroupRow[];
  initialGroupIds: string[];
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<Set<string>>(() => new Set(initialGroupIds));
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const apply = async (): Promise<void> => {
    setBusy(true);
    setFailed(null);
    const adds = groups.filter(
      (group) => selected.has(group.id) && !initialGroupIds.includes(group.id),
    );
    const removes = groups.filter(
      (group) => !selected.has(group.id) && initialGroupIds.includes(group.id),
    );
    const results = await Promise.allSettled([
      ...adds.map((group) =>
        api(`/api/admin/groups/${group.id}/members`, {
          method: 'POST',
          body: { userId: target.id },
        }),
      ),
      ...removes.map((group) =>
        api(`/api/admin/groups/${group.id}/members/${target.id}`, { method: 'DELETE' }),
      ),
    ]);
    setBusy(false);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure !== undefined && failure.status === 'rejected') {
      setFailed(errorMessage(failure.reason));
      return;
    }
    onDone();
  };

  return (
    <FormDialog
      title={t('settings:colGroups')}
      scrimClassName="dialog-scrim--users"
      submitLabel={t('settings:save')}
      canSubmit
      pending={busy}
      error={failed}
      onClose={onClose}
      onSubmit={() => void apply()}
    >
      {groups.length === 0 ? (
        <p className="users-dialog-note">{t('common:emptyOverview')}</p>
      ) : (
        groups.map((group) => (
          <label className="field field--check" key={group.id}>
            <input
              type="checkbox"
              checked={selected.has(group.id)}
              onChange={(event) =>
                setSelected((previous) => {
                  const next = new Set(previous);
                  if (event.target.checked) {
                    next.add(group.id);
                  } else {
                    next.delete(group.id);
                  }
                  return next;
                })
              }
            />
            {group.name}
          </label>
        ))
      )}
    </FormDialog>
  );
}

/** Create/rename dialog for one group (`groups.create`/`groups.rename`). */
function GroupFormDialog({
  group,
  onClose,
  onDone,
}: {
  group: GroupRow | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(group?.name ?? '');
  const save = useMutation({
    mutationFn: () =>
      group === null
        ? api<GroupRow>('/api/admin/groups', { method: 'POST', body: { name: name.trim() } })
        : api<GroupRow>(`/api/admin/groups/${group.id}`, {
            method: 'PUT',
            body: { name: name.trim() },
          }),
    onSuccess: () => onDone(),
  });
  return (
    <FormDialog
      title={group === null ? t('settings:createGroup') : t('settings:renameGroup')}
      scrimClassName="dialog-scrim--users"
      submitLabel={group === null ? t('common:create') : t('settings:save')}
      busyLabel={t('common:creating')}
      canSubmit={name.trim() !== ''}
      pending={save.isPending}
      error={save.isError ? errorMessage(save.error) : null}
      onClose={onClose}
      onSubmit={() => save.mutate()}
    >
      <TextField
        id="group-name"
        label={t('common:fieldName')}
        value={name}
        onChange={(value) => setName(value)}
      />
    </FormDialog>
  );
}

/** Delete confirmation — the service also drops memberships and grants, so
 * the dialog says so before the destructive call. */
function GroupDeleteDialog({
  group,
  onClose,
  onDone,
}: {
  group: GroupRow;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const remove = useMutation({
    mutationFn: () => api(`/api/admin/groups/${group.id}`, { method: 'DELETE' }),
    onSuccess: () => onDone(),
  });
  return (
    <FormDialog
      title={t('settings:deleteGroup')}
      scrimClassName="dialog-scrim--users"
      submitLabel={t('common:delete')}
      canSubmit
      pending={remove.isPending}
      error={remove.isError ? errorMessage(remove.error) : null}
      onClose={onClose}
      onSubmit={() => remove.mutate()}
    >
      <p className="users-dialog-note">{t('settings:deleteGroupConfirm')}</p>
    </FormDialog>
  );
}

/** Member management for one group: current members with a remove button
 * plus a select over the still-unmembered tenant members. */
function GroupMembersDialog({
  group,
  members,
  allMembers,
  busy,
  error,
  onAdd,
  onRemove,
  onClose,
}: {
  group: GroupRow;
  members: GroupMemberRow[];
  allMembers: MemberRow[];
  busy: boolean;
  error: string | null;
  onAdd: (userId: string) => void;
  onRemove: (userId: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [pick, setPick] = useState('');
  const memberIds = new Set(members.map((member) => member.id));
  const candidates = allMembers.filter((member) => !memberIds.has(member.id));
  return (
    <FormDialog
      title={t('settings:membersOf', { name: group.name })}
      scrimClassName="dialog-scrim--users"
      submitLabel={t('settings:done')}
      canSubmit
      pending={false}
      error={error}
      onClose={onClose}
      onSubmit={onClose}
    >
      {members.length === 0 ? (
        <p className="users-dialog-note">{t('common:emptyOverview')}</p>
      ) : (
        <ul className="users-members">
          {members.map((member) => (
            <li className="users-member" key={member.id}>
              <span>
                {member.name} <span className="users-member__mail">{member.email}</span>
              </span>
              <button
                type="button"
                className="users-member__remove"
                disabled={busy}
                onClick={() => onRemove(member.id)}
              >
                {t('settings:removeMember')}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="users-member-add">
        <select
          aria-label={t('settings:addMember')}
          value={pick}
          onChange={(event) => setPick(event.target.value)}
        >
          <option value="">{t('settings:pickMember')}</option>
          {candidates.map((member) => (
            <option key={member.id} value={member.id}>
              {member.name} — {member.email}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="users-copy"
          disabled={busy || pick === ''}
          onClick={() => {
            onAdd(pick);
            setPick('');
          }}
        >
          {t('settings:addMember')}
        </button>
      </div>
    </FormDialog>
  );
}

type DialogState =
  | { kind: 'invite' }
  | { kind: 'role'; target: UserRow }
  | { kind: 'groups'; target: UserRow }
  | { kind: 'groupCreate' }
  | { kind: 'groupRename'; group: GroupRow }
  | { kind: 'groupDelete'; group: GroupRow }
  | { kind: 'groupMembers'; group: GroupRow }
  | null;

export function UsersPage() {
  const { t } = useTranslation();
  const me = useAuthMe();
  const isAdmin = me.data?.tenant?.role === 'admin';
  const tenantKey = me.data?.tenant?.key ?? null;
  const tenantName = me.data?.tenant?.name ?? '';
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<'users' | 'groups'>('users');
  const [search, setSearch] = useState('');
  const [dialog, setDialog] = useState<DialogState>(null);

  const adminKey = ['admin', tenantKey] as const;
  const membersKey = (groupId: string) => [...adminKey, 'group-members', groupId] as const;
  const refreshAdmin = (): void => {
    void queryClient.invalidateQueries({ queryKey: adminKey });
  };
  const refreshAndClose = (): void => {
    refreshAdmin();
    setDialog(null);
  };

  const users = useQuery({
    queryKey: [...adminKey, 'users'],
    queryFn: () => api<{ users: MemberRow[] }>('/api/admin/users'),
    enabled: isAdmin,
    retry: false,
  });
  const invitations = useQuery({
    queryKey: [...adminKey, 'invitations'],
    queryFn: () => api<{ invitations: InvitationRow[] }>('/api/admin/invitations'),
    enabled: isAdmin,
    retry: false,
  });
  const groups = useQuery({
    queryKey: [...adminKey, 'groups'],
    queryFn: () => api<{ groups: GroupRow[] }>('/api/admin/groups'),
    enabled: isAdmin,
    retry: false,
  });
  const groupList = groups.data?.groups ?? [];
  const memberLists = useQueries({
    queries: groupList.map((group) => ({
      queryKey: membersKey(group.id),
      queryFn: () => api<{ members: GroupMemberRow[] }>(`/api/admin/groups/${group.id}/members`),
      enabled: isAdmin,
      retry: false,
    })),
  });

  /** Group names per user id, assembled from the per-group member lists. */
  const groupNamesByUser = new Map<string, string[]>();
  groupList.forEach((group, index) => {
    for (const member of memberLists[index]?.data?.members ?? []) {
      const names = groupNamesByUser.get(member.id) ?? [];
      names.push(group.name);
      groupNamesByUser.set(member.id, names);
    }
  });

  const memberRows: UserRow[] = (users.data?.users ?? []).map((member) => ({
    key: `m:${member.id}`,
    kind: 'member' as const,
    id: member.id,
    email: member.email,
    name: member.name,
    role: member.role,
    groups: groupNamesByUser.get(member.id) ?? [],
  }));
  const memberEmails = new Set(memberRows.map((row) => row.email));
  // An invitation to an address that is already a member (joined through a
  // second path while the link stayed open) would duplicate the row.
  const invitedRows: UserRow[] = (invitations.data?.invitations ?? [])
    .filter((invitation) => !memberEmails.has(invitation.email))
    .map((invitation) => ({
      key: `i:${invitation.id}`,
      kind: 'invitation' as const,
      id: invitation.id,
      email: invitation.email,
      name: invitation.email,
      role: invitation.role,
      groups: [] as string[],
    }));
  const allRows = [...memberRows, ...invitedRows];

  const needle = search.trim().toLowerCase();
  const rows =
    needle === ''
      ? allRows
      : allRows.filter(
          (row) =>
            row.name.toLowerCase().includes(needle) || row.email.toLowerCase().includes(needle),
        );
  const filteredGroups =
    needle === ''
      ? groupList
      : groupList.filter((group) => group.name.toLowerCase().includes(needle));

  const memberAdd = useMutation({
    mutationFn: (variables: { groupId: string; userId: string }) =>
      api(`/api/admin/groups/${variables.groupId}/members`, {
        method: 'POST',
        body: { userId: variables.userId },
      }),
    onSuccess: refreshAdmin,
  });
  const memberRemove = useMutation({
    mutationFn: (variables: { groupId: string; userId: string }) =>
      api(`/api/admin/groups/${variables.groupId}/members/${variables.userId}`, {
        method: 'DELETE',
      }),
    onSuccess: refreshAdmin,
  });
  const revoke = useMutation({
    mutationFn: (invitationId: string) =>
      api(`/api/admin/invitations/${invitationId}`, { method: 'DELETE' }),
    onSuccess: refreshAdmin,
  });

  const roleLabel = (role: 'admin' | 'user'): string =>
    role === 'admin' ? t('settings:roleAdmin') : t('settings:roleUser');

  const openGroupMembers =
    dialog !== null && dialog.kind === 'groupMembers'
      ? groupList.find((group) => group.id === dialog.group.id)
      : undefined;
  const groupMembersData =
    openGroupMembers === undefined
      ? undefined
      : memberLists[groupList.indexOf(openGroupMembers)]?.data?.members;

  if (!isAdmin) {
    // The menu hides this entry for non-admins; a typed URL bounces back to
    // the page every signed-in user may see (the admin endpoints would 403).
    return <Navigate to="/settings/appearance" replace />;
  }

  return (
    <>
      <div className="users-header">
        <div className="settings-page-title">
          <h1>{t('settings:users')}</h1>
          <p>{t('settings:usersSub', { name: tenantName })}</p>
        </div>
        <button
          type="button"
          className="users-primary"
          onClick={() => setDialog(tab === 'users' ? { kind: 'invite' } : { kind: 'groupCreate' })}
        >
          {tab === 'users' ? t('settings:inviteUserAction') : t('settings:createGroup')}
        </button>
      </div>

      {users.isError && <ErrorNote error={users.error} />}
      {invitations.isError && <ErrorNote error={invitations.error} />}
      {groups.isError && <ErrorNote error={groups.error} />}
      {revoke.isError && <ErrorNote error={revoke.error} />}

      <div className="users-controls">
        <div role="tablist" aria-label={t('settings:tabsLabel')} className="users-tabs">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'users'}
            className="users-tab"
            onClick={() => setTab('users')}
          >
            {`${t('settings:usersTab')} · ${String(allRows.length)}`}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'groups'}
            className="users-tab"
            onClick={() => setTab('groups')}
          >
            {`${t('settings:colGroups')} · ${String(groupList.length)}`}
          </button>
        </div>
        <div className="field users-search">
          <label className="users-hidden" htmlFor="users-search-input">
            {tab === 'users' ? t('settings:usersSearchLabel') : t('settings:groupsSearchLabel')}
          </label>
          <span className="users-search__icon" aria-hidden="true">
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
          </span>
          <input
            id="users-search-input"
            type="search"
            placeholder={
              tab === 'users'
                ? t('settings:usersSearchPlaceholder')
                : t('settings:groupsSearchPlaceholder')
            }
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      </div>

      {tab === 'users' ? (
        <div className="users-table-card">
          <table className="users-table">
            <thead>
              <tr>
                <th>{t('settings:colName')}</th>
                <th>{t('settings:colRole')}</th>
                <th>{t('settings:colGroups')}</th>
                <th>{t('settings:colStatus')}</th>
                <th>{t('settings:colLastActive')}</th>
                <th>
                  <span className="users-hidden">{t('settings:rowActions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && !users.isPending && (
                <tr>
                  <td colSpan={6} className="users-table__muted">
                    {t('common:emptyOverview')}
                  </td>
                </tr>
              )}
              {users.isPending && (
                <tr>
                  <td colSpan={6} className="users-table__muted">
                    {t('common:loading')}
                  </td>
                </tr>
              )}
              {rows.map((row) => (
                <tr key={row.key}>
                  <td>
                    <div className="users-person">
                      <span className="users-avatar">{initials(row.name)}</span>
                      <span className="users-person__meta">
                        <span className="users-person__name">{row.name}</span>
                        <span className="users-person__mail">{row.email}</span>
                      </span>
                    </div>
                  </td>
                  <td>{roleLabel(row.role)}</td>
                  <td className="users-table__muted">
                    {row.groups.length === 0 ? DASH : row.groups.join(', ')}
                  </td>
                  <td>
                    <span
                      className={`users-badge ${
                        row.kind === 'member' ? 'users-badge--success' : 'users-badge--warning'
                      }`}
                    >
                      {row.kind === 'member'
                        ? t('settings:statusActive')
                        : t('settings:statusInvited')}
                    </span>
                  </td>
                  <td className="users-table__muted">{DASH}</td>
                  <td className="users-actions-cell">
                    <RowMenu
                      items={
                        row.kind === 'member'
                          ? [
                              {
                                id: 'role',
                                label: t('settings:changeRole'),
                                onSelect: () => setDialog({ kind: 'role', target: row }),
                              },
                              {
                                id: 'groups',
                                label: t('settings:colGroups'),
                                onSelect: () => setDialog({ kind: 'groups', target: row }),
                              },
                            ]
                          : [
                              {
                                id: 'revoke',
                                label: t('settings:revokeInvitation'),
                                danger: true,
                                onSelect: () => revoke.mutate(row.id),
                              },
                            ]
                      }
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="users-table-card">
          <table className="users-table">
            <thead>
              <tr>
                <th>{t('settings:colName')}</th>
                <th>{t('settings:colMembers')}</th>
                <th>
                  <span className="users-hidden">{t('settings:rowActions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {groups.isPending && (
                <tr>
                  <td colSpan={3} className="users-table__muted">
                    {t('common:loading')}
                  </td>
                </tr>
              )}
              {filteredGroups.length === 0 && !groups.isPending && (
                <tr>
                  <td colSpan={3} className="users-table__muted">
                    {t('common:emptyOverview')}
                  </td>
                </tr>
              )}
              {filteredGroups.map((group) => (
                <tr key={group.id}>
                  <td className="users-person__name">{group.name}</td>
                  <td className="users-table__muted">{String(group.memberCount)}</td>
                  <td className="users-actions-cell">
                    <RowMenu
                      items={[
                        {
                          id: 'members',
                          label: t('settings:colMembers'),
                          onSelect: () => setDialog({ kind: 'groupMembers', group }),
                        },
                        {
                          id: 'rename',
                          label: t('common:rename'),
                          onSelect: () => setDialog({ kind: 'groupRename', group }),
                        },
                        {
                          id: 'delete',
                          label: t('common:delete'),
                          danger: true,
                          onSelect: () => setDialog({ kind: 'groupDelete', group }),
                        },
                      ]}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {dialog !== null && dialog.kind === 'invite' && (
        <InviteDialog onClose={() => setDialog(null)} onDone={refreshAndClose} />
      )}
      {dialog !== null && dialog.kind === 'role' && (
        <RoleDialog
          target={{ id: dialog.target.id, name: dialog.target.name, role: dialog.target.role }}
          onClose={() => setDialog(null)}
          onDone={refreshAndClose}
        />
      )}
      {dialog !== null && dialog.kind === 'groups' && (
        <GroupsDialog
          target={{ id: dialog.target.id, name: dialog.target.name }}
          groups={groupList}
          initialGroupIds={groupList
            .filter((group) => dialog.target.groups.includes(group.name))
            .map((group) => group.id)}
          onClose={() => setDialog(null)}
          onDone={refreshAndClose}
        />
      )}
      {dialog !== null && dialog.kind === 'groupCreate' && (
        <GroupFormDialog group={null} onClose={() => setDialog(null)} onDone={refreshAndClose} />
      )}
      {dialog !== null && dialog.kind === 'groupRename' && (
        <GroupFormDialog
          group={dialog.group}
          onClose={() => setDialog(null)}
          onDone={refreshAndClose}
        />
      )}
      {dialog !== null && dialog.kind === 'groupDelete' && (
        <GroupDeleteDialog
          group={dialog.group}
          onClose={() => setDialog(null)}
          onDone={refreshAndClose}
        />
      )}
      {dialog !== null && dialog.kind === 'groupMembers' && openGroupMembers !== undefined && (
        <GroupMembersDialog
          group={openGroupMembers}
          members={groupMembersData ?? []}
          allMembers={users.data?.users ?? []}
          busy={memberAdd.isPending || memberRemove.isPending}
          error={
            memberAdd.isError
              ? errorMessage(memberAdd.error)
              : memberRemove.isError
                ? errorMessage(memberRemove.error)
                : null
          }
          onAdd={(userId) => memberAdd.mutate({ groupId: openGroupMembers.id, userId })}
          onRemove={(userId) => memberRemove.mutate({ groupId: openGroupMembers.id, userId })}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  );
}
