/**
 * Vitest global setup — safety net for the schema isolation of database
 * tests (rule u). It runs once per test process against the development
 * PostgreSQL server named in /opt/data/secrets/moniki-dev.env and never
 * creates or drops databases.
 *
 * - At the start of a run it drops stale `test_%` schemas older than two
 *   hours; the timestamp embedded in the schema name (test_<epoch-millis>
 *   _<random>) is its creation time, so crashed runs clean up on the next one.
 * - At teardown it FAILS the run when this run leaked a `test_%` schema or
 *   left any table in schema `public` — leaks are harness bugs and must
 *   surface as gate failures, not silently accumulate on the server.
 */
import { Pool } from 'pg';

const CREDENTIALS_FILE = '/opt/data/secrets/moniki-dev.env';
const STALE_AFTER_MS = 2 * 60 * 60 * 1000;

/** `test_<epoch-millis>_<hex>` — the harness naming scheme. */
const SCHEMA_NAME = /^test_(\d{10,})_[0-9a-f]+$/;

function requiredDatabaseUrl(): string {
  const url = process.env.DATABASE_URL?.trim() ?? '';
  if (url === '') {
    throw new Error(
      'database test global setup: DATABASE_URL is not set. Load the development ' +
        `server credentials first: set -a; . ${CREDENTIALS_FILE}; set +a`,
    );
  }
  return url;
}

/** Names of all `test_%` schemas of the connected database. */
async function listTestSchemas(pool: Pool): Promise<string[]> {
  // Constant catalog query; the escaped underscore is the literal of the
  // harness naming scheme, so foreign schemas are never touched.
  const rows = await pool.query(
    "select nspname as name from pg_namespace where nspname like 'test\\_%' order by nspname",
  );
  return rows.rows.map((row: { name: string }) => row.name);
}

function embeddedMillis(name: string): number {
  return Number(SCHEMA_NAME.exec(name)?.[1]);
}

export default async function setup(): Promise<() => Promise<void>> {
  const databaseUrl = requiredDatabaseUrl();
  const startedAt = Date.now();

  const sweep = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    for (const name of await listTestSchemas(sweep)) {
      const created = embeddedMillis(name);
      if (Number.isFinite(created) && startedAt - created > STALE_AFTER_MS) {
        await sweep.query(`drop schema if exists "${name.replaceAll('"', '""')}" cascade`);
      }
    }
  } finally {
    await sweep.end();
  }

  return async function teardown(): Promise<void> {
    const pool = new Pool({ connectionString: requiredDatabaseUrl(), max: 1 });
    try {
      const leaked = (await listTestSchemas(pool)).filter((name) => {
        const created = embeddedMillis(name);
        return Number.isFinite(created) && created >= startedAt;
      });
      // Constant catalog query: every relation that is a table of `public`.
      const tables = await pool.query(
        'select c.relname as name from pg_class c ' +
          'join pg_namespace n on n.oid = c.relnamespace ' +
          "where n.nspname = 'public' and c.relkind in ('r', 'p', 'm', 'f') order by 1",
      );
      const problems: string[] = [];
      if (leaked.length > 0) {
        problems.push(`leaked test schemas: ${leaked.join(', ')}`);
      }
      if ((tables.rowCount ?? 0) > 0) {
        problems.push(
          `tables left in schema public: ${tables.rows.map((r: { name: string }) => r.name).join(', ')}`,
        );
      }
      if (problems.length > 0) {
        throw new Error(
          `test database hygiene check failed — ${problems.join('; ')}. Tests use ` +
            'schemas test_<timestamp>_<random> in the moniki database only and never ' +
            'create objects in public (docs/rules/hermes-rules.md rule u).',
        );
      }
    } finally {
      await pool.end();
    }
  };
}
