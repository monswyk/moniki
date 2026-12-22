/**
 * Page lifecycle metadata carried on the collaborative document (card U1).
 *
 * Publish/unpublish change `pages.status` in the database, which connected
 * clients never notice on their own — the document content does not move.
 * The server therefore stamps the current status into this shared map on
 * every publish and unpublish; observing clients react by refetching the
 * page, so the status badge and the Publish/Unpublish toggle follow the
 * action immediately for every connected editor (spec 04 "Publish and
 * versions", card U1). The map is metadata only: the editor content lives
 * in the `default` fragment, and both persistence and the published/dirty
 * comparison ignore this map.
 */
export const PAGE_META_MAP = 'moniki:page-meta';

/** The map key holding the current `pages.status` ('draft' | 'published'). */
export const PAGE_META_STATUS_KEY = 'status';

/** The map key holding the stamp's wall-clock time. It makes every stamp an
 * observable change even when the status value itself repeats. */
export const PAGE_META_STAMP_KEY = 'stamp';
