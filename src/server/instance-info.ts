import { readFileSync } from 'node:fs';
import { sql, type Kysely } from 'kysely';
import type { Database } from './db/schema.js';

/**
 * Instance facts for Settings > About (card F5): memory limit reading,
 * database product/version probing. Every part is best-effort — a failing
 * part yields null, never an exception for the whole answer (card point 5).
 */

/** cgroup v2 unlimited marker; v1 spells it out as (near) INT64_MAX. */
const UNLIMITED_CGROUP_FLOOR = 2 ** 62;

/**
 * Parses one cgroup memory.limit value. Returns null for the unlimited
 * sentinel ("max" in v2, the INT64_MAX rounding in v1), non-numeric content,
 * zero and absurdly large values — the caller shows no limit in all these
 * cases. Pure function so tests can feed it file contents directly.
 */
export function parseMemoryLimit(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === 'max' || !/^\d+$/.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0 || value >= UNLIMITED_CGROUP_FLOOR) {
    return null;
  }
  return value;
}

type FileReader = (path: string) => string;

const CGROUP_V2_PATH = '/sys/fs/cgroup/memory.max';
const CGROUP_V1_PATH = '/sys/fs/cgroup/memory/memory.limit_in_bytes';

/**
 * Container memory limit in bytes: cgroup v2 first, then v1; null when both
 * are unreadable (plain host, old kernel) or name an unlimited value.
 */
export function memoryLimitBytes(read: FileReader = (p) => readFileSync(p, 'utf8')): number | null {
  for (const path of [CGROUP_V2_PATH, CGROUP_V1_PATH]) {
    let raw: string;
    try {
      raw = read(path);
    } catch {
      continue;
    }
    const value = parseMemoryLimit(raw);
    if (value !== null) {
      return value;
    }
    // A readable file whose content parses to null is a decisive answer
    // ("max"/unlimited) on that cgroup version — the other version's file
    // would describe the same container, so stop here.
    return null;
  }
  return null;
}

/** Human-readable database product per dialect kind; unknown kinds pass
 * through with a capitalised first letter — product only, no version probe. */
export function databaseProduct(kind: string): string {
  switch (kind) {
    case 'postgres':
      return 'PostgreSQL';
    case 'mysql':
      return 'MySQL';
    case 'sqlite':
      return 'SQLite';
    default:
      return kind === '' ? kind : kind[0]!.toUpperCase() + kind.slice(1);
  }
}

/** Statement that reports the server/library version per dialect. */
function versionQuery(kind: string): string | null {
  switch (kind) {
    case 'postgres':
      return "select current_setting('server_version')";
    case 'mysql':
      return 'select version()';
    case 'sqlite':
      return 'select sqlite_version()';
    default:
      return null;
  }
}

/** Resolves to null instead of rejecting when the probe takes too long or
 * fails — including a synchronous throw while building the statement. */
async function attempt<T>(work: () => Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([(async () => work())().catch(() => null), guard]);
  } finally {
    clearTimeout(timer);
  }
}

/** All database probes share this short budget so /api/system/instance stays snappy. */
export const DATABASE_PROBE_TIMEOUT_MS = 1_500;

/** Live connection state: one trivial query within the probe budget. */
export async function databaseConnected(
  db: Kysely<Database>,
  timeoutMs = DATABASE_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  const result = await attempt(() => sql`select 1`.execute(db), timeoutMs);
  return result !== null;
}

/**
 * Database server/library version for the known dialects; null for unknown
 * dialects (product only) and null on any failure or timeout. PostgreSQL
 * answers current_setting('server_version') — a bare version string, not the
 * verbose `version()` banner.
 */
export async function databaseServerVersion(
  db: Kysely<Database>,
  kind: string,
  timeoutMs = DATABASE_PROBE_TIMEOUT_MS,
): Promise<string | null> {
  const query = versionQuery(kind);
  if (query === null) {
    return null;
  }
  const result = await attempt(() => sql`${sql.raw(query)}`.execute(db), timeoutMs);
  const firstRow: unknown = result?.rows[0];
  const value =
    typeof firstRow === 'object' && firstRow !== null ? Object.values(firstRow)[0] : undefined;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}
