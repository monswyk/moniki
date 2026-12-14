import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema.js';

/**
 * One recursive CTE over the page subtree below one page
 * (docs/spec/02: hierarchy queries use `WITH RECURSIVE`; rule g keeps the
 * `tenant_id` filter explicit because `scoped()` cannot wrap a CTE — the
 * root page id is bound alongside it, so no other tenant's rows ever enter
 * the recursion).
 *
 * Unlike `page-tree.ts` this recursion deliberately does NOT filter
 * `deleted_at`: card 14b moves and soft-deletes a subtree as a unit, so it
 * must reach the structure below a soft-deleted intermediate page (move:
 * their `book_id`/`chapter_id` follow so a later restore finds them in the
 * right container; delete: live descendants under a deleted ancestor must
 * still receive the trash timestamp). Callers that only want live rows
 * filter the ids themselves against the `pages` table.
 */
export async function listPageDescendantIds(
  db: Kysely<Database>,
  tenantId: string,
  pageId: string,
): Promise<string[]> {
  const result = await sql<{ id: string }>`
    with recursive subtree (id) as (
      select id from pages
      where tenant_id = ${tenantId} and id = ${pageId}
      union all
      select p.id from pages as p
      join subtree on p.parent_page_id = subtree.id
      where p.tenant_id = ${tenantId}
    )
    select id from subtree where id <> ${pageId}
  `.execute(db);
  return result.rows.map((row) => row.id);
}
