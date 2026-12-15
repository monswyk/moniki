/**
 * Shapes returned by the Moniki REST API (docs/spec/02, docs/spec/05). They
 * mirror the service output schemas on the server (`tree.get`, the `*.get` /
 * `*.list` / `*.create` services) without importing server code — the web
 * bundle compiles under its own tsconfig and never reaches into src/server.
 */

export type NodeType = 'organization' | 'project' | 'book' | 'chapter' | 'page';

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

export interface Organization {
  id: string;
  key: string;
  name: string;
  description: string | null;
  position: number;
}

export interface OrganizationWithRole extends Organization {
  role: ObjectRole;
}

export interface Project {
  id: string;
  organizationId: string;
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
  organization: CrumbRef;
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
  updatedByName: string | null;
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
