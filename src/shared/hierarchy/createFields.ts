/**
 * Shared create/rename form field schemas (card F1). The server services and
 * the web create dialogs validate with exactly these schemas, so a client
 * that passes here is a client the server accepts (`src/shared` is compiled
 * into both builds).
 */
import { z } from 'zod';

const KEY_PATTERN = /^[a-z0-9-]{2,32}$/;
const NAME_MAX = 200; // organizations.name / projects.name / books.name are varchar(200)
const TITLE_MAX = 200; // chapters.title / pages.title are varchar(200)
const DESCRIPTION_MAX = 2000; // `text` columns; cap keeps payloads sane

/** Organization/project key: lowercase a-z, 0-9 and hyphens, 2-32 chars. */
export const keySchema = z
  .string()
  .regex(KEY_PATTERN, 'Key must be 2-32 lowercase letters, digits or hyphens');

/** Trimmed, non-empty name (organization, project, book). */
export const nameSchema = z.string().trim().min(1).max(NAME_MAX);

/** Trimmed, non-empty title (chapter, page, rename). */
export const titleSchema = z.string().trim().min(1).max(TITLE_MAX);

/** Trimmed, non-empty optional description. */
export const descriptionSchema = z.string().trim().min(1).max(DESCRIPTION_MAX);

/**
 * Key suggestion from a name: lower-cased, diacritics folded, runs of
 * characters outside the key alphabet collapsed to single hyphens, trimmed
 * and capped at 32 characters (`Test Org` → `test-org`). The suggestion may
 * end up shorter than the 2-character minimum while the user is still
 * typing — validation surfaces that, the suggestion itself never lies.
 */
export function slugifyKey(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
}
