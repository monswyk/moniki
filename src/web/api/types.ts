/**
 * Shapes returned by the Moniki REST API (docs/spec/02, docs/spec/05). They
 * mirror the service output schemas on the server (`tree.get`, the `*.get` /
 * `*.list` / `*.create` services) without importing server code — the web
 * bundle compiles under its own tsconfig and never reaches into src/server.
 * The `versions.*` shapes reuse the shared pure diff module's types directly.
 */
import type { DocsDiff } from '../../shared/editor/diff';

export type NodeType = 'space' | 'project' | 'book' | 'chapter' | 'page';

/** Effective role of the caller on an object (docs/spec/03). */
export type ObjectRole = 'admin' | 'editor' | 'reader' | 'none';

export interface TreeNode {
  type: NodeType;
  id: string;
  title: string;
  position: number;
  hasChildren: boolean;
  /** Pages only: draft or published. */
  status?: 'draft' | 'published';
  /** Present only on levels the server expanded (card 14 `tree.get`). */
  children?: TreeNode[];
}

export interface TreeResponse {
  nodes: TreeNode[];
}

/** Output of `nodes.move` / `nodes.reorder` (card 14b): the new placement. */
export interface NodeMoveResult {
  type: NodeType;
  id: string;
  parent: { type: NodeType; id: string } | null;
  position: number;
}

export interface Space {
  id: string;
  key: string;
  name: string;
  description: string | null;
  position: number;
}

export interface SpaceWithRole extends Space {
  role: ObjectRole;
}

export interface Project {
  id: string;
  spaceId: string;
  key: string;
  name: string;
  description: string | null;
  position: number;
}

export interface ProjectWithRole extends Project {
  role: ObjectRole;
}

export interface Book {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  coverAttachmentId: string | null;
  isPublic: boolean;
  position: number;
}

/** A stored file (server `attachmentSchema`, docs/spec/03): the answer of
 * `attachments.upload` and the shape the editor's attachment node links to. */
export interface Attachment {
  id: string;
  pageId: string;
  filename: string;
  mime: string;
  size: number;
}

export interface BookWithRole extends Book {
  role: ObjectRole;
  chapterCount: number;
  pageCount: number;
}

export interface Chapter {
  id: string;
  bookId: string;
  title: string;
  description: string | null;
  position: number;
}

export interface CrumbRef {
  id: string;
  title: string;
}

export interface PageBreadcrumb {
  space: CrumbRef;
  project: CrumbRef;
  book: CrumbRef;
  chapter: CrumbRef | null;
  /** Ancestor pages, root-most first. */
  parents: CrumbRef[];
}

export interface Page {
  id: string;
  bookId: string;
  chapterId: string | null;
  parentPageId: string | null;
  title: string;
  slug: string;
  status: 'draft' | 'published';
  version: number;
  position: number;
}

export interface PageWithContent extends Page {
  contentJson: string | null;
  role: ObjectRole;
  breadcrumb: PageBreadcrumb;
  // Read-view meta line (card U6): last change time and updater name.
  updatedAt: number;
  // Card 24 (spec 04 "Publish and versions"): the live collaboration state
  // is newer than the last publish.
  hasUnpublishedChanges: boolean;
  updatedByName: string | null;
}

// --- versions (card 29, mirrors `versions.*` service outputs of card 28) ---

/** Publication source of a stored version; the UI labels are i18n keys. */
export type VersionSource = 'ui' | 'mcp' | 'import';

/** One row of `versions.list` (newest first, paged). */
export interface VersionListItem {
  version: number;
  title: string;
  /** null when the stored author id has no user row. */
  author: { id: string; name: string } | null;
  source: VersionSource;
  createdAt: number;
}

export interface VersionsListResponse {
  items: VersionListItem[];
  total: number;
}

/** One stored version with its full document (`versions.get`). */
export interface VersionDetail {
  version: number;
  title: string;
  contentJson: string;
}

export interface DiffSide {
  version: number | 'live';
  title: string;
}

/** `versions.diff` — the shared `DocsDiff` shape plus the resolved sides. */
export interface VersionDiffResponse extends DocsDiff {
  from: DiffSide;
  to: DiffSide;
}

/** True when a page document carries no blocks yet (card 17: the page view
 * shows the i18n "No content yet" hint for these; documents with blocks
 * render through `PageContent` — card 19). */
export function isPageContentEmpty(contentJson: string | null): boolean {
  if (contentJson === null) {
    return true;
  }
  try {
    const parsed: unknown = JSON.parse(contentJson);
    if (typeof parsed !== 'object' || parsed === null) {
      return false;
    }
    const content = (parsed as { content?: unknown }).content;
    return content === undefined || (Array.isArray(content) && content.length === 0);
  } catch {
    // Unparseable text is treated as content — the editor card will decide
    // what to render; the hint is only for provably empty documents.
    return false;
  }
}

// --- Backup (card BR3, spec 11 section 11; mirrors the `backup.*` service
// outputs of BR1/BR2) -------------------------------------------------------

/** Scope selector accepted by every backup endpoint (spec 11 section 1). */
export type BackupScopeType = 'instance' | 'tenant' | 'space' | 'project' | 'book' | 'vault';

/** A node the caller may back up (output of `backup.access`). */
export interface BackupAccessNode {
  type: 'space' | 'project' | 'book';
  id: string;
  name: string;
}

export interface BackupAccessResponse {
  instance: boolean;
  tenant: boolean;
  all: boolean;
  nodes: BackupAccessNode[];
  tenant_id: string | null;
  tenant_name: string | null;
  /** Live vaults the caller may back up (card V11). */
  vaults: { id: string; name: string }[];
}

/** Summary of the archive manifest (output of `backup.validate`). */
export interface BackupSummary {
  format_version: number;
  moniki_version: string;
  created_at: string;
  scope: {
    type: BackupScopeType;
    id: string | null;
    name: string;
    path: { type: 'tenant' | 'space' | 'project' | 'book'; id: string; name: string }[];
  };
  entities: Record<string, number>;
  attachment_files: number;
  attachment_bytes: number;
}

export interface BackupValidateResponse {
  upload_id: string;
  filename: string;
  summary: BackupSummary;
  replacement: { target_name: string | null; target_path: string[]; parent_missing: boolean };
}

export type RestoreJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

/** Output of `GET /api/speech/status` (card D9/D10): voice-to-text
 * availability of this instance plus the maximum recording length. */
export interface SpeechStatus {
  enabled: boolean;
  maxSeconds: number;
}

/** Output of `GET /api/backup/restore/:jobId`. */
export interface RestoreJobResponse {
  job_id: string;
  status: RestoreJobStatus;
  stage: string;
  counts: Record<string, number> | null;
  pre_restore_backup: string | null;
  /** Full path of the pre-restore archive under the server's data dir. */
  pre_restore_path: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}
