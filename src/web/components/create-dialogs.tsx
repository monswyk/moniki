import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router';
import { api, ApiError } from '../api/client';
import {
  useBook,
  useChapter,
  useInvalidateContent,
  useOrganization,
  usePage,
  useProject,
} from '../api/queries';
import type { Book, Chapter, Organization, Page, Project } from '../api/types';
import { pageHref } from '../routes';
import { useAuthMe } from '../auth';
import { FormDialog, TextAreaField, TextField } from './Dialog';

/**
 * Create dialogs for every object kind (card 17). Fields mirror the service
 * inputs exactly (`organizations.create`, `projects.create`, `books.create`,
 * `chapters.create`, `pages.create`). Each dialog first consults the `get`
 * service of the parent (shared query cache with the pages) and only renders
 * the form when that role permits the create; readers see the permission
 * hint instead, and the server is the actual gate either way. After a
 * successful create the content queries are invalidated (tree refresh) and
 * the app navigates to the new node.
 */

const KEY_PATTERN = /^[a-z0-9-]{2,32}$/;

function postCreate<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, { method: 'POST', body });
}

/** Translated failure text of a failed mutation: the server already
 * translated its envelope, only non-API failures need a local fallback. */
function useMutationError() {
  const { t } = useTranslation();
  return (err: unknown): string => (err instanceof ApiError ? err.message : t('errors:internal'));
}

function useTenantKey(): string {
  const { tenantKey } = useParams<{ tenantKey: string }>();
  return tenantKey ?? '';
}

/** `manage` on the parent organization/project (docs/spec/03). */
function canManage(role: string | undefined): boolean {
  return role === 'admin';
}

/** `edit` on the book behind the target. */
function canEdit(role: string | undefined): boolean {
  return role === 'editor' || role === 'admin';
}

/** Renders the form dialog only when the consulted role permits creating;
 * while the role query is in flight the dialog shows the loading hint. */
function GateDialog({
  title,
  allowed,
  pending,
  onClose,
  children,
}: {
  title: string;
  allowed: boolean;
  pending: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  if (allowed && !pending) {
    return <>{children}</>;
  }
  return (
    <FormDialog
      title={title}
      submitLabel={t('common:create')}
      canSubmit={false}
      pending={false}
      error={null}
      onClose={onClose}
      onSubmit={() => undefined}
    >
      {pending ? <p>{t('common:loading')}</p> : <p role="alert">{t('common:noPermission')}</p>}
    </FormDialog>
  );
}

export function OrganizationDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const tenantKey = useTenantKey();
  const invalidate = useInvalidateContent();
  const errorMessage = useMutationError();
  const [key, setKey] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);

  const create = useMutation({
    mutationFn: () =>
      postCreate<Organization>('/api/organizations', {
        key,
        name,
        ...(description.trim().length > 0 ? { description: description.trim() } : {}),
      }),
    onSuccess: (org) => {
      invalidate();
      onClose();
      navigate(`/t/${tenantKey}/o/${org.key}`);
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const keyValid = KEY_PATTERN.test(key.trim());
  return (
    <FormDialog
      title={t('tree:newOrganization')}
      submitLabel={t('common:create')}
      canSubmit={keyValid && name.trim().length > 0}
      pending={create.isPending}
      error={error}
      onClose={onClose}
      onSubmit={() => create.mutate()}
    >
      <TextField
        id="create-org-key"
        label={t('common:fieldKey')}
        value={key}
        onChange={setKey}
        hint={t('common:fieldKeyHint')}
      />
      <TextField
        id="create-org-name"
        label={t('common:fieldName')}
        value={name}
        onChange={setName}
      />
      <TextAreaField
        id="create-org-description"
        label={t('common:fieldDescription')}
        value={description}
        onChange={setDescription}
      />
    </FormDialog>
  );
}

export function ProjectDialog({
  orgId,
  orgKey,
  onClose,
}: {
  orgId: string;
  orgKey: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const tenantKey = useTenantKey();
  const invalidate = useInvalidateContent();
  const errorMessage = useMutationError();
  const [key, setKey] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const org = useOrganization(orgId);

  const create = useMutation({
    mutationFn: () =>
      postCreate<Project>(`/api/organizations/${orgId}/projects`, {
        key,
        name,
        ...(description.trim().length > 0 ? { description: description.trim() } : {}),
      }),
    onSuccess: (project) => {
      invalidate();
      onClose();
      navigate(`/t/${tenantKey}/o/${orgKey}/p/${project.key}`);
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const keyValid = KEY_PATTERN.test(key.trim());
  return (
    <GateDialog
      title={t('tree:newProject')}
      allowed={canManage(org.data?.role)}
      pending={org.isPending}
      onClose={onClose}
    >
      <FormDialog
        title={t('tree:newProject')}
        submitLabel={t('common:create')}
        canSubmit={keyValid && name.trim().length > 0}
        pending={create.isPending}
        error={error}
        onClose={onClose}
        onSubmit={() => create.mutate()}
      >
        <TextField
          id="create-project-key"
          label={t('common:fieldKey')}
          value={key}
          onChange={setKey}
          hint={t('common:fieldKeyHint')}
        />
        <TextField
          id="create-project-name"
          label={t('common:fieldName')}
          value={name}
          onChange={setName}
        />
        <TextAreaField
          id="create-project-description"
          label={t('common:fieldDescription')}
          value={description}
          onChange={setDescription}
        />
      </FormDialog>
    </GateDialog>
  );
}

export function BookDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const tenantKey = useTenantKey();
  const invalidate = useInvalidateContent();
  const errorMessage = useMutationError();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [isPublic, setIsPublic] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const project = useProject(projectId);

  const create = useMutation({
    mutationFn: () =>
      postCreate<Book>(`/api/projects/${projectId}/books`, {
        name,
        ...(description.trim().length > 0 ? { description: description.trim() } : {}),
        isPublic,
      }),
    onSuccess: (book) => {
      invalidate();
      onClose();
      navigate(`/t/${tenantKey}/b/${book.id}`);
    },
    onError: (err) => setError(errorMessage(err)),
  });

  return (
    <GateDialog
      title={t('tree:newBook')}
      allowed={canManage(project.data?.role)}
      pending={project.isPending}
      onClose={onClose}
    >
      <FormDialog
        title={t('tree:newBook')}
        submitLabel={t('common:create')}
        canSubmit={name.trim().length > 0}
        pending={create.isPending}
        error={error}
        onClose={onClose}
        onSubmit={() => create.mutate()}
      >
        <TextField
          id="create-book-name"
          label={t('common:fieldName')}
          value={name}
          onChange={setName}
        />
        <TextAreaField
          id="create-book-description"
          label={t('common:fieldDescription')}
          value={description}
          onChange={setDescription}
        />
        <label className="field field--check" htmlFor="create-book-public">
          <input
            id="create-book-public"
            type="checkbox"
            checked={isPublic}
            onChange={(event) => setIsPublic(event.target.checked)}
          />
          <span>{t('common:fieldIsPublic')}</span>
        </label>
      </FormDialog>
    </GateDialog>
  );
}

export function ChapterDialog({ bookId, onClose }: { bookId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const tenantKey = useTenantKey();
  const invalidate = useInvalidateContent();
  const errorMessage = useMutationError();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const book = useBook(bookId);

  const create = useMutation({
    mutationFn: () =>
      postCreate<Chapter>(`/api/books/${bookId}/chapters`, {
        title,
        ...(description.trim().length > 0 ? { description: description.trim() } : {}),
      }),
    onSuccess: (chapter) => {
      invalidate();
      onClose();
      navigate(`/t/${tenantKey}/c/${chapter.id}`);
    },
    onError: (err) => setError(errorMessage(err)),
  });

  return (
    <GateDialog
      title={t('tree:newChapter')}
      allowed={canEdit(book.data?.role)}
      pending={book.isPending}
      onClose={onClose}
    >
      <FormDialog
        title={t('tree:newChapter')}
        submitLabel={t('common:create')}
        canSubmit={title.trim().length > 0}
        pending={create.isPending}
        error={error}
        onClose={onClose}
        onSubmit={() => create.mutate()}
      >
        <TextField
          id="create-chapter-title"
          label={t('common:fieldTitle')}
          value={title}
          onChange={setTitle}
        />
        <TextAreaField
          id="create-chapter-description"
          label={t('common:fieldDescription')}
          value={description}
          onChange={setDescription}
        />
      </FormDialog>
    </GateDialog>
  );
}

/** Exactly one placement, mirroring `pages.create` (docs/spec/02). */
export type PagePlacement = { bookId: string } | { chapterId: string } | { parentPageId: string };

export function PageDialog({
  placement,
  onClose,
}: {
  placement: PagePlacement;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const tenantKey = useTenantKey();
  const invalidate = useInvalidateContent();
  const errorMessage = useMutationError();
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Resolve the book behind the placement to consult its role — chapter and
  // sub-page targets resolve through their book (docs/spec/03).
  const isChapter = 'chapterId' in placement;
  const isSubpage = 'parentPageId' in placement;
  const chapter = useChapter(isChapter ? placement.chapterId : undefined);
  const parentPage = usePage(isSubpage ? placement.parentPageId : undefined);
  const directBookId = 'bookId' in placement ? placement.bookId : undefined;
  const bookId = directBookId ?? chapter.data?.bookId ?? parentPage.data?.bookId;
  const book = useBook(bookId);
  const resolvingBook = bookId === undefined;
  const titleText = isSubpage ? t('tree:newSubpage') : t('tree:newPage');

  const create = useMutation({
    mutationFn: () => postCreate<Page>('/api/pages', { ...placement, title }),
    onSuccess: (page) => {
      invalidate();
      onClose();
      navigate(pageHref(tenantKey, page.id, page.slug));
    },
    onError: (err) => setError(errorMessage(err)),
  });

  return (
    <GateDialog
      title={titleText}
      allowed={canEdit(book.data?.role)}
      pending={resolvingBook || book.isPending}
      onClose={onClose}
    >
      <FormDialog
        title={titleText}
        submitLabel={t('common:create')}
        canSubmit={title.trim().length > 0}
        pending={create.isPending}
        error={error}
        onClose={onClose}
        onSubmit={() => create.mutate()}
      >
        <TextField
          id="create-page-title"
          label={t('common:fieldTitle')}
          value={title}
          onChange={setTitle}
        />
      </FormDialog>
    </GateDialog>
  );
}

/** True when the signed-in user may create organizations (tenant admin,
 * the role `auth.me` reports for the selected tenant). */
export function useCanCreateOrganization(): boolean {
  const me = useAuthMe();
  return me.data?.tenant?.role === 'admin';
}
