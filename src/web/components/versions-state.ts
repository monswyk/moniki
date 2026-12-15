import type { JSONContent } from '@tiptap/core';
import type { TFunction } from 'i18next';

/**
 * Pure helpers for the versions UI (card 29, docs/spec/04 "History"). The
 * whole history state lives in the page URL's search params so every view is
 * a deep link: `?history=1` opens the panel, `?version=n` shows a stored
 * version read-only, `?diff=a..b` compares (`b` may be the string `live`,
 * the published page state). Nothing here touches React.
 */

export type VersionsView =
  | { kind: 'page' }
  | { kind: 'panel' }
  | { kind: 'version'; version: number | 'live' }
  | { kind: 'diff'; from: number; to: number | 'live' };

/** Parses a version token: a positive integer or the literal `live`. */
function parseVersionToken(token: string): number | 'live' | null {
  if (token === 'live') {
    return 'live';
  }
  const value = Number(token);
  return Number.isInteger(value) && value >= 1 ? value : null;
}

/** Parses `location.search` into the versions view; malformed values fall
 * back to the plain page view (a broken deep link must not hide content). */
export function parseVersionsView(search: string): VersionsView {
  const params = new URLSearchParams(search);
  const diff = params.get('diff');
  if (diff !== null) {
    const parts = diff.split('..');
    if (parts.length === 2) {
      // Only the right side may be `live` (the server's input schema).
      const from = parseVersionToken(parts[0] ?? '');
      const to = parseVersionToken(parts[1] ?? '');
      if (from !== null && from !== 'live' && to !== null && from !== to) {
        return { kind: 'diff', from, to };
      }
    }
    return { kind: 'page' };
  }
  const version = params.get('version');
  if (version !== null) {
    const parsed = parseVersionToken(version);
    if (parsed !== null) {
      return { kind: 'version', version: parsed };
    }
    return { kind: 'page' };
  }
  if (params.get('history') !== null) {
    return { kind: 'panel' };
  }
  return { kind: 'page' };
}

/** True while the URL selects one of the history views. */
export function isVersionsView(view: VersionsView): boolean {
  return view.kind !== 'page';
}

/** Builds the `diff` search-param value for a pair of sides (numbers and
 * the optional `live` side; the older side stays on the left). */
export function buildDiffParam(from: number, to: number | 'live'): string {
  return `diff=${from}..${to}`;
}

/** The pageId segment of a tenant page route, or null on other routes. */
export function pageIdFromPath(pathname: string): string | null {
  const match = /^\/t\/[^/]+\/page\/([^/?#]+)/.exec(pathname);
  const segment = match?.[1];
  if (segment === undefined) {
    return null;
  }
  // Page params are `<uuid>-<slug>` (routes.ts splits at the fixed id length).
  const id = segment.slice(0, 36);
  return id.length === 36 && segment.charAt(36) === '-' ? id : null;
}

/** Unpublished changes (card 29 point 1): the server field added by card
 * 24 reports a live collaboration state newer than the last publish. The
 * fallback keeps the original rule for drafts that predate the field: a
 * page holding content but never published. Published pages had their live
 * state as their newest version until collaboration made them diverge. */
export function hasUnpublishedChanges(page: {
  status: 'draft' | 'published';
  contentJson: string | null;
  hasUnpublishedChanges?: boolean;
}): boolean {
  if (page.hasUnpublishedChanges === true) {
    return true;
  }
  if (page.status !== 'draft' || page.contentJson === null) {
    return false;
  }
  try {
    const parsed = JSON.parse(page.contentJson) as JSONContent;
    return (parsed.content ?? []).length > 0;
  } catch {
    return false;
  }
}

/** Parses a stored version/page JSON string; anything unparseable renders as
 * an empty document, mirroring `parseContentDoc` of the page view. */
export function parseStoredContent(contentJson: string | null): JSONContent {
  if (contentJson !== null) {
    try {
      const parsed: unknown = JSON.parse(contentJson);
      if (parsed !== null && typeof parsed === 'object' && (parsed as JSONContent).type === 'doc') {
        return parsed as JSONContent;
      }
    } catch {
      // fall through to the empty document
    }
  }
  return { type: 'doc', content: [{ type: 'paragraph' }] };
}

/**
 * Relative time label of a version card meta line (Versions.dc.html
 * "Torsten Schubert · heute, 16:05"): "today, HH:mm" and "yesterday, HH:mm"
 * for the recent days, otherwise the full numeric date; the absolute
 * timestamp belongs in the tooltip (versionTimeTitle).
 */
export function versionTimeLabel(createdAt: number, t: TFunction, now: Date = new Date()): string {
  const date = new Date(createdAt);
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  // The screen shows 24-hour clock times ("heute, 16:05").
  const time = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  if (createdAt >= dayStart) {
    return `${t('common:updatedToday')}, ${time}`;
  }
  if (createdAt >= dayStart - 86_400_000) {
    return `${t('common:updatedYesterday')}, ${time}`;
  }
  return new Intl.DateTimeFormat(undefined, {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(date);
}

/** Absolute timestamp for the tooltip of a relative label (card 29: "date
 * relative + absolute tooltip via Intl"). */
export function versionTimeTitle(createdAt: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeStyle: 'short' }).format(
    new Date(createdAt),
  );
}
