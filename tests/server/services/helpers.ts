import { pino } from 'pino';
import type { Kysely } from 'kysely';
import { getT } from '../../../src/server/i18n.js';
import type { Database } from '../../../src/server/db/schema.js';
import type { ServiceContext, ServiceUser } from '../../../src/server/services/define.js';

/**
 * A Kysely handle no test handler ever queries; the pipeline only passes the
 * context through to handlers. Cast keeps ServiceContext honest without an
 * open database in unit tests.
 */
export const noopDb = {} as Kysely<Database>;

export function silentLogger() {
  return pino({ level: 'silent' });
}

export const testUser: ServiceUser = {
  id: 'u-1',
  email: 'test@example.com',
  name: 'Test User',
  isInstanceAdmin: false,
  tenantRole: 'user',
};

/** ServiceContext for unit tests; override any field per case. The default
 * runtime has no storage — unit tests that reach file operations must inject
 * one, so a forgotten injection fails loudly instead of touching disk. */
export function makeContext(overrides: Partial<ServiceContext> = {}): ServiceContext {
  return {
    tenantId: 'tenant-1',
    user: null,
    db: noopDb,
    logger: silentLogger(),
    t: getT(),
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    source: 'ui',
    ip: '127.0.0.1',
    sessionId: null,
    tokenName: null,
    tokenAccess: null,
    setCookie: null,
    runtime: {
      storage: {
        put: () => Promise.reject(new Error('test context has no storage')),
        delete: () => Promise.reject(new Error('test context has no storage')),
        exists: () => Promise.reject(new Error('test context has no storage')),
        get: () => {
          throw new Error('test context has no storage');
        },
      },
      maxUploadBytes: 50 * 1024 * 1024,
      // Restore uploads (card BR2): the default mirrors the production
      // default of MONIKI_RESTORE_MAX_MB; file-cap behaviour is asserted in
      // the restore tests with deliberately small caps.
      restoreMaxBytes: 2048 * 1024 * 1024,
      baseUrl: 'https://wiki.example.com',
      // Never touched: the stub storage above rejects every operation, and
      // no unit-level service uses the materialised-backup path.
      dataDir: '/tmp/moniki-test-data',
      vaultMirrorDir: null,
      // Language add-ons (card E1): no MONIKI_LANGUAGES codes by default;
      // the language tests override.
      enabledLanguages: [],
      // Footer source link default (card L1); tests do not assert it.
      sourceUrl: 'https://github.com/monswyk/moniki',
      // About page probes (card F5): defaults matching the app wiring.
      mcpEnabled: true,
      databaseKind: 'postgres',
      // Voice-to-text (card D9): off by default; speech tests override.
      speech: {
        enabled: false,
        maxSeconds: 120,
        endpoint: null,
      },
    },
    ...overrides,
  };
}

/** Env for buildApp in HTTP tests: lazy PostgreSQL placeholder (never
 * connected — the database handle is injected via deps, fatal logging). The
 * port-1 host is a canary: an accidental connection fails locally without
 * ever reaching the development server (rule u). Real database tests point
 * DATABASE_URL at handle.databaseUrl from the harness instead. */
export function testEnv(): Record<string, string> {
  return {
    DATABASE_URL: 'postgres://placeholder@127.0.0.1:1/placeholder',
    BASE_URL: 'https://wiki.example.com',
    SECRET_KEY: 'a'.repeat(32),
    LOG_LEVEL: 'fatal',
  };
}
