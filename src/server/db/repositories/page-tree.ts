import { sql, type Kysely } from 'kysely';
import type { Database, PageStatus } from '../schema.js';

/**
 * One recursive CTE over the page tree of a single book
 * (docs/spec/02: hierarchy queries use `WITH RECURSIVE`; rule g keeps the
 * `tenant_id` filter explicit because `scoped()` cannot wrap a CTE — the
 * book id is bound alongside it, so no other tenant's or book's rows ever
 * enter the recursion).
 *
 * `tree.get` (card 14) calls this once per book that appears in the result
 * — never once per page, so the assembly has no N+1. The roots are the live
 * pages without a parent (book top level and chapter top level alike); the
 * recursion joins children onto live parents only, which hides the subtree
 * of a soft-deleted page exactly like the services do row by row.
 */
export interface PageTreeRow {
  id: string;
  title: string;
  status: PageStatus;
  position: number;
  /** Sibling column of `parent_page_id`: the chapter whose top level a
   * parentless page sits on (null = book top level). */
  chapter_id: string | null;
  parent_page_id: string | null;
  /** 1 for parentless pages, +1 per nesting level below. */
  depth: number;
}

/** All live pages of one book with their nesting depth, breadth-order
 * (depth, then position, then id). Portable SQL only: plain columns, one
 * UNION ALL recursion, no dialect features. */
export async function loadBookPageTree(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
): Promise<PageTreeRow[]> {
  const result = await sql<PageTreeRow>`
    with recursive page_tree (
      id, title, status, position, chapter_id, parent_page_id, depth
    ) as (
      select id, title, status, position, chapter_id, parent_page_id, 1
      from pages
      where tenant_id = ${tenantId} and book_id = ${bookId}
        and parent_page_id is null and deleted_at is null
      union all
      select p.id, p.title, p.status, p.position, p.chapter_id, p.parent_page_id, pt.depth + 1
      from pages as p
      join page_tree as pt on p.parent_page_id = pt.id
      where p.tenant_id = ${tenantId} and p.book_id = ${bookId} and p.deleted_at is null
    )
    select id, title, status, position, chapter_id, parent_page_id, depth
    from page_tree
    order by depth, position, id
  `.execute(db);
  return result.rows.map((row) => ({
    id: row.id,
    title: row.title,
    status: row.status,
    position: Number(row.position),
    chapter_id: row.chapter_id,
    parent_page_id: row.parent_page_id,
    depth: Number(row.depth),
  }));
}
