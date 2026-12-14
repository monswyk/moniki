import type { NodeType } from './api/types';

/**
 * URL helpers for the tenant routes (docs/spec/05 line "URLs"):
 * `/t/<tenant>/o/<orgKey>/p/<projectKey>/b/<bookId>/c/<chapterId>`, page
 * `/t/<tenant>/page/<pageId>-<slug>`.
 */

/** Entity ids are UUIDv7 — exactly 36 characters (src/server/db/util.ts). */
export const ID_LENGTH = 36;

/** Path of the page view; the slug is optional, bare ids stay valid URLs. */
export function pageHref(tenantKey: string, pageId: string, slug?: string): string {
  const suffix = slug !== undefined && slug.length > 0 ? `-${slug}` : '';
  return `/t/${tenantKey}/page/${pageId}${suffix}`;
}

/** Resolves the id a route segment addresses (a key or a bare id). */
export function resolveSegment(
  segment: string,
  rows: { id: string; key: string }[] | undefined,
): string | undefined {
  const found = rows?.find((row) => row.key === segment || row.id === segment);
  if (found !== undefined) {
    return found.id;
  }
  return segment.length === ID_LENGTH ? segment : undefined;
}

/** Splits the `pageId-slug` route param back into its parts. The id is a
 * UUID (it contains hyphens itself), so the split point is the fixed length,
 * not the first hyphen. */
export function parsePageParam(param: string): { pageId: string; slug?: string } {
  if (param.length > ID_LENGTH + 1 && param.charAt(ID_LENGTH) === '-') {
    return { pageId: param.slice(0, ID_LENGTH), slug: param.slice(ID_LENGTH + 1) };
  }
  return { pageId: param };
}

/** Link target of a tree node. Organizations and projects are routed by key
 * (spec 05); the tree only knows ids, so the caller supplies the keys it has
 * (the tree resolves organization keys from `organizations.list`, and unknown
 * trail keys fall back to the id — the overview pages accept both). */
export function nodeHref(
  tenantKey: string,
  node: { type: NodeType; id: string },
  trail: { orgKey?: string; projectKey?: string } = {},
): string {
  switch (node.type) {
    case 'organization':
      return `/t/${tenantKey}/o/${trail.orgKey ?? node.id}`;
    case 'project':
      return `/t/${tenantKey}/o/${trail.orgKey ?? ''}/p/${trail.projectKey ?? node.id}`;
    case 'book':
      return `/t/${tenantKey}/b/${node.id}`;
    case 'chapter':
      return `/t/${tenantKey}/c/${node.id}`;
    case 'page':
      return pageHref(tenantKey, node.id);
  }
}
