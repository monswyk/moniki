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

/** ServiceContext for unit tests; override any field per case. */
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
    setCookie: null,
    ...overrides,
  };
}

/** Env for buildApp in HTTP tests: lazy SQLite placeholder, fatal logging. */
export function testEnv(): Record<string, string> {
  return {
    DATABASE_URL: 'sqlite:/data/moniki.db',
    BASE_URL: 'https://wiki.example.com',
    SECRET_KEY: 'a'.repeat(32),
    LOG_LEVEL: 'fatal',
  };
}
