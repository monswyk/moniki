import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router';
import { api, ApiError } from '../api/client';
import {
  descriptionSchema,
  keySchema,
  nameSchema,
  slugifyKey,
  titleSchema,
} from '../../shared/hierarchy/createFields';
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
import {
  FormDialog,
  TextAreaField,
  TextField,
  useFormValidation,
  type ValidationField,
} from './Dialog';

/**
 * Create dialogs for every object kind (card 17). Fields mirror the service
 * inputs exactly (`organizations.create`, `projects.create`, `books.create`,
 * `chapters.create`, `pages.create`). Each dialog first consults the `get`
 * service of the parent (shared query cache with the pages) and only renders
 * the form when that role permits the create; readers see the permission
 * hint instead, and the server is the actual gate either way. After a
 * successful create the content queries are invalidated (tree refresh) and
 * the app navigates to the new node.
 *
 * Card F1 gave the dialogs their feedback layer: values are validated on
 * submit with the very schemas the server services apply (shared through
 * `src/shared/hierarchy/createFields`) — errors appear under the offending
 * field, the dialog stays open and the first invalid field takes focus. A
 * server error renders above the buttons, a `key_taken` conflict lands on the
 * key field, and the submit button is busy and disabled while the request
 * runs, so a double submit is impossible.
 */

/** Field specs are declared in display order; validate() focuses the first
 * invalid one and shows every field message at once. */
function keyField(inputId: string): ValidationField {
  return { name: 'key', inputId, schema: keySchema };
}

function nameField(inputId: string): ValidationField {
  return { name: 'name', inputId, schema: nameSchema };
}

function titleField(inputId: string): ValidationField {
  return { name: 'title', inputId, schema: titleSchema };
}

function descriptionField(inputId: string): ValidationField {
  return { name: 'description', inputId, schema: descriptionSchema, optional: true };
}

function postCreate<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, { method: 'POST', body });
}

/** Translated failure text of a failed mutation: the server already
 * translated its envelope (card 09); a rejected fetch (network failure)
 * gets its own text, anything else falls back to the generic message. */
export function useMutationError() {
  const { t } = useTranslation();
  return (err: unknown): string =>
    err instanceof ApiError
      ? err.message
      : err instanceof TypeError
        ? t('errors:network')
        : t('errors:internal');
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

/** Route a failed create: a `key_taken` conflict is a statement about the
 * key field, everything else is a dialog-level error above the buttons. */
function useCreateErrorHandler(
  setError: (message: string | null) => void,
  setFieldError: (name: string, message: string) => void,
) {
  const { t } = useTranslation();
  const errorMessage = useMutationError();
  return (err: unknown) => {
    setError(null);
    if (err instanceof ApiError && err.code === 'key_taken') {
      setFieldError('key', t('common:keyExists'));
    } else {
      setError(errorMessage(err));
    }
  };
}

export function OrganizationDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const tenantKey = useTenantKey();
  const invalidate = useInvalidateContent();
  const [key, setKey] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { errors, validate, clearError, setFieldError } = useFormValidation(
    [
      keyField('create-org-key'),
      nameField('create-org-name'),
      descriptionField('create-org-description'),
    ],
    () => ({ key, name, description }),
  );
  const handleError = useCreateErrorHandler(setError, setFieldError);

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
    onError: handleError,
  });

  const submit = () => {
    setError(null);
    if (!validate()) {
      return;
    }
    create.mutate();
  };

  return (
    <FormDialog
      title={t('tree:newOrganization')}
      submitLabel={t('common:create')}
      busyLabel={t('common:creating')}
      canSubmit={true}
      pending={create.isPending}
      error={error}
      onClose={onClose}
      onSubmit={submit}
    >
      <TextField
        id="create-org-key"
        label={t('common:fieldKey')}
        value={key}
        onChange={(value) => {
          setKey(value);
          setKeyTouched(true);
          clearError('key');
        }}
        hint={t('common:fieldKeyHint')}
        error={errors.key}
      />
      <TextField
        id="create-org-name"
        label={t('common:fieldName')}
        value={name}
        onChange={(value) => {
          setName(value);
          clearError('name');
          if (!keyTouched) {
            setKey(slugifyKey(value));
            clearError('key');
          }
        }}
        error={errors.name}
      />
      <TextAreaField
        id="create-org-description"
        label={t('common:fieldDescription')}
        value={description}
        onChange={(value) => {
          setDescription(value);
          clearError('description');
        }}
        error={errors.description}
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
  const [key, setKey] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const org = useOrganization(orgId);
  const { errors, validate, clearError, setFieldError } = useFormValidation(
    [
      keyField('create-project-key'),
      nameField('create-project-name'),
      descriptionField('create-project-description'),
    ],
    () => ({ key, name, description }),
  );
  const handleError = useCreateErrorHandler(setError, setFieldError);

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
    onError: handleError,
  });

  const submit = () => {
    setError(null);
    if (!validate()) {
      return;
    }
    create.mutate();
  };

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
        busyLabel={t('common:creating')}
        canSubmit={true}
        pending={create.isPending}
        error={error}
        onClose={onClose}
        onSubmit={submit}
      >
        <TextField
          id="create-project-key"
          label={t('common:fieldKey')}
          value={key}
          onChange={(value) => {
            setKey(value);
            setKeyTouched(true);
            clearError('key');
          }}
          hint={t('common:fieldKeyHint')}
          error={errors.key}
        />
        <TextField
          id="create-project-name"
          label={t('common:fieldName')}
          value={name}
          onChange={(value) => {
            setName(value);
            clearError('name');
            if (!keyTouched) {
              setKey(slugifyKey(value));
              clearError('key');
            }
          }}
          error={errors.name}
        />
        <TextAreaField
          id="create-project-description"
          label={t('common:fieldDescription')}
          value={description}
          onChange={(value) => {
            setDescription(value);
            clearError('description');
          }}
          error={errors.description}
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
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [isPublic, setIsPublic] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const project = useProject(projectId);
  const { errors, validate, clearError } = useFormValidation(
    [nameField('create-book-name'), descriptionField('create-book-description')],
    () => ({ name, description }),
  );
  const handleError = useCreateErrorHandler(setError, () => undefined);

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
    onError: handleError,
  });

  const submit = () => {
    setError(null);
    if (!validate()) {
      return;
    }
    create.mutate();
  };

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
        busyLabel={t('common:creating')}
        canSubmit={true}
        pending={create.isPending}
        error={error}
        onClose={onClose}
        onSubmit={submit}
      >
        <TextField
          id="create-book-name"
          label={t('common:fieldName')}
          value={name}
          onChange={(value) => {
            setName(value);
            clearError('name');
          }}
          error={errors.name}
        />
        <TextAreaField
          id="create-book-description"
          label={t('common:fieldDescription')}
          value={description}
          onChange={(value) => {
            setDescription(value);
            clearError('description');
          }}
          error={errors.description}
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
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const book = useBook(bookId);
  const { errors, validate, clearError } = useFormValidation(
    [titleField('create-chapter-title'), descriptionField('create-chapter-description')],
    () => ({ title, description }),
  );
  const handleError = useCreateErrorHandler(setError, () => undefined);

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
    onError: handleError,
  });

  const submit = () => {
    setError(null);
    if (!validate()) {
      return;
    }
    create.mutate();
  };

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
        busyLabel={t('common:creating')}
        canSubmit={true}
        pending={create.isPending}
        error={error}
        onClose={onClose}
        onSubmit={submit}
      >
        <TextField
          id="create-chapter-title"
          label={t('common:fieldTitle')}
          value={title}
          onChange={(value) => {
            setTitle(value);
            clearError('title');
          }}
          error={errors.title}
        />
        <TextAreaField
          id="create-chapter-description"
          label={t('common:fieldDescription')}
          value={description}
          onChange={(value) => {
            setDescription(value);
            clearError('description');
          }}
          error={errors.description}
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
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { errors, validate, clearError } = useFormValidation(
    [titleField('create-page-title')],
    () => ({ title }),
  );
  const handleError = useCreateErrorHandler(setError, () => undefined);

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
    onError: handleError,
  });

  const submit = () => {
    setError(null);
    if (!validate()) {
      return;
    }
    create.mutate();
  };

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
        busyLabel={t('common:creating')}
        canSubmit={true}
        pending={create.isPending}
        error={error}
        onClose={onClose}
        onSubmit={submit}
      >
        <TextField
          id="create-page-title"
          label={t('common:fieldTitle')}
          value={title}
          onChange={(value) => {
            setTitle(value);
            clearError('title');
          }}
          error={errors.title}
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
