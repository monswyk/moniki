/** Connection pool cap shared by the PostgreSQL and MySQL drivers. */
const MAX_SERVER_CONNECTIONS = 10;

const SUPPORTED_FORMS =
  'postgres://…, postgresql://…, mysql://…, mariadb://…, sqlite:<path> or sqlite::memory:';

const SCHEME = /^([a-z][a-z0-9+.-]*):/i;

/** Raised when DATABASE_URL cannot be understood; messages never echo credentials. */
export class DatabaseUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseUrlError';
  }
}

/** Driver-independent description of a parsed DATABASE_URL. */
export type ParsedDatabaseUrl =
  | { kind: 'postgres'; url: string; maxConnections: number }
  | { kind: 'mysql'; url: string; maxConnections: number }
  | { kind: 'sqlite'; path: string };

/**
 * Parses DATABASE_URL (docs/spec/01-architecture.md) into a ParsedDatabaseUrl.
 * `mariadb://` is rewritten to `mysql://` because the mysql2 driver only
 * understands its own scheme. Errors name the offending scheme, never the
 * full URL, so credentials cannot leak into logs.
 */
export function parseDatabaseUrl(url: string): ParsedDatabaseUrl {
  const value = url.trim();
  if (value === '') {
    throw new DatabaseUrlError(`DATABASE_URL is empty. Supported forms: ${SUPPORTED_FORMS}`);
  }

  const scheme = SCHEME.exec(value)?.[1]?.toLowerCase();
  switch (scheme) {
    case 'postgres':
    case 'postgresql':
      assertServerUrl(value, scheme);
      return { kind: 'postgres', url: value, maxConnections: MAX_SERVER_CONNECTIONS };
    case 'mysql':
    case 'mariadb': {
      assertServerUrl(value, scheme);
      const url = scheme === 'mariadb' ? `mysql://${value.slice(scheme.length + 3)}` : value;
      return { kind: 'mysql', url, maxConnections: MAX_SERVER_CONNECTIONS };
    }
    case 'sqlite': {
      const path = value.slice(scheme.length + 1);
      if (path === '') {
        throw new DatabaseUrlError(
          'DATABASE_URL with scheme "sqlite" needs a file path or ":memory:".',
        );
      }
      return { kind: 'sqlite', path };
    }
    default:
      throw new DatabaseUrlError(
        scheme === undefined
          ? `DATABASE_URL has no recognised scheme. Supported forms: ${SUPPORTED_FORMS}`
          : `DATABASE_URL scheme "${scheme}" is not supported. Supported forms: ${SUPPORTED_FORMS}`,
      );
  }
}

/** Validates that a postgres/mysql URL has the `//host` shape the drivers need. */
function assertServerUrl(value: string, scheme: string): void {
  if (!value.toLowerCase().startsWith(`${scheme}://`)) {
    throw new DatabaseUrlError(`DATABASE_URL scheme "${scheme}" requires "//" followed by a host.`);
  }

  let parsed: URL | undefined;
  try {
    parsed = new URL(value);
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined) {
    throw new DatabaseUrlError(`DATABASE_URL with scheme "${scheme}" is not a valid URL.`);
  }
  if (parsed.hostname === '') {
    throw new DatabaseUrlError(`DATABASE_URL with scheme "${scheme}" must include a host.`);
  }
}
