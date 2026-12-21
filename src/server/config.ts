import type { Level } from 'pino';
import { z } from 'zod';

/** Raw environment input; undefined means "not set". */
export type Env = Record<string, string | undefined>;

/** Pino log levels accepted by LOG_LEVEL. */
export type LogLevel = Level;

export interface S3Config {
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  region: string;
}

export interface AdminConfig {
  email: string;
  password: string;
}

/** Parsed, validated and frozen application configuration. */
export interface AppConfig {
  databaseUrl: string;
  baseUrl: string;
  secretKey: string;
  storage: 'fs' | 's3';
  /** Null unless STORAGE is s3. */
  s3: S3Config | null;
  mcpEnabled: boolean;
  /** Activated two-letter language codes, lower case. */
  languages: readonly string[];
  /** Bootstrap admin; null unless email and password are both set. */
  admin: AdminConfig | null;
  port: number;
  logLevel: LogLevel;
  dataDir: string;
  /** Upload size cap in megabytes (MAX_UPLOAD_MB, default 50). */
  maxUploadMb: number;
  /** Restore upload cap in megabytes (MONIKI_RESTORE_MAX_MB, default 2048,
   * docs/spec/11 section 8). */
  restoreMaxMb: number;
  /** Loaded collaboration documents before the LRU memory guard evicts
   * (COLLAB_MAX_DOCS, default 200; docs/spec/01 "Resource targets"). */
  maxCollabDocs: number;
}

/** Raised for invalid configuration; each problem is one English line naming the variable. */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(problems.join('\n'));
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const S3_VARIABLES = [
  'S3_ENDPOINT',
  'S3_BUCKET',
  'S3_ACCESS_KEY',
  'S3_SECRET_KEY',
  'S3_REGION',
] as const;

const LANGUAGE_CODE = /^[a-z]{2}$/i;

/** Values of these variables are matched case-insensitively. */
const CASE_FOLDED_KEYS = new Set(['STORAGE', 'MCP_ENABLED', 'LOG_LEVEL']);

const envSchema = z
  .looseObject({
    DATABASE_URL: z.string({ error: 'required' }),
    BASE_URL: z.string({ error: 'required' }).check(z.url({ error: 'must be a valid URL' })),
    SECRET_KEY: z
      .string({ error: 'required' })
      .check(z.minLength(32, { error: 'must be at least 32 characters' })),
    STORAGE: z.enum(['fs', 's3'], { error: 'must be fs or s3' }).default('fs'),
    S3_ENDPOINT: z.string().optional(),
    S3_BUCKET: z.string().optional(),
    S3_ACCESS_KEY: z.string().optional(),
    S3_SECRET_KEY: z.string().optional(),
    S3_REGION: z.string().optional(),
    MCP_ENABLED: z.enum(['true', 'false'], { error: 'must be true or false' }).default('true'),
    MONIKI_LANGUAGES: z.string().default(''),
    MONIKI_ADMIN_EMAIL: z
      .string()
      .check(z.email({ error: 'must be a valid email address' }))
      .optional(),
    MONIKI_ADMIN_PASSWORD: z
      .string()
      .check(z.minLength(12, { error: 'must be at least 12 characters' }))
      .optional(),
    PORT: z
      .string()
      .refine((value) => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535, {
        error: 'must be an integer between 1 and 65535',
      })
      .default('3000'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'], {
        error: 'must be one of fatal, error, warn, info, debug, trace',
      })
      .default('info'),
    DATA_DIR: z.string().default('/data'),
    MAX_UPLOAD_MB: z
      .string()
      .refine((value) => /^\d+$/.test(value) && Number(value) >= 1, {
        error: 'must be an integer of at least 1',
      })
      .default('50'),
    // Name fixed by docs/spec/11 section 8 (BR2): bounds the restore upload
    // body and the total uncompressed bytes of one archive.
    MONIKI_RESTORE_MAX_MB: z
      .string()
      .refine((value) => /^\d+$/.test(value) && Number(value) >= 1, {
        error: 'must be an integer of at least 1',
      })
      .default('2048'),
    COLLAB_MAX_DOCS: z
      .string()
      .refine((value) => /^\d+$/.test(value) && Number(value) >= 1, {
        error: 'must be an integer of at least 1',
      })
      .default('200'),
  })
  .superRefine((value, ctx) => {
    const addProblem = (name: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [name], message });

    if (value.STORAGE === 's3') {
      for (const name of S3_VARIABLES) {
        if (value[name] === undefined) {
          addProblem(name, 'required when STORAGE is s3');
        }
      }
    }

    const hasEmail = value.MONIKI_ADMIN_EMAIL !== undefined;
    const hasPassword = value.MONIKI_ADMIN_PASSWORD !== undefined;
    if (hasEmail && !hasPassword) {
      addProblem('MONIKI_ADMIN_PASSWORD', 'required when MONIKI_ADMIN_EMAIL is set');
    }
    if (hasPassword && !hasEmail) {
      addProblem('MONIKI_ADMIN_EMAIL', 'required when MONIKI_ADMIN_PASSWORD is set');
    }

    if (value.MONIKI_LANGUAGES !== '') {
      for (const entry of value.MONIKI_LANGUAGES.split(',')) {
        const token = entry.trim();
        if (token === '') {
          addProblem(
            'MONIKI_LANGUAGES',
            'must not contain empty entries (double or trailing comma)',
          );
        } else if (!LANGUAGE_CODE.test(token)) {
          addProblem(
            'MONIKI_LANGUAGES',
            'must be a comma-separated list of two-letter codes, e.g. de,es,fr',
          );
        }
      }
    }
  });

/** Trims values, treats blank ones as unset and case-folds flag variables. */
function normalizeEnv(env: Env): Env {
  const normalized: Env = {};
  for (const [key, raw] of Object.entries(env)) {
    if (raw === undefined) {
      continue;
    }
    const trimmed = raw.trim();
    if (trimmed === '') {
      continue;
    }
    normalized[key] = CASE_FOLDED_KEYS.has(key) ? trimmed.toLowerCase() : trimmed;
  }
  return normalized;
}

/** Last line of defense for cross-field guarantees the schema cannot express in its output type. */
function requireValue(value: string | undefined, name: string): string {
  if (value === undefined) {
    throw new ConfigError([`${name}: required when STORAGE is s3`]);
  }
  return value;
}

function deepFreeze<T extends object>(value: T): T {
  for (const nested of Object.values(value)) {
    if (nested !== null && typeof nested === 'object') {
      deepFreeze(nested);
    }
  }
  return Object.freeze(value);
}

/**
 * Parses the environment into a typed, frozen configuration.
 * Throws ConfigError with one English line per problem (variable name and reason,
 * never the offending value).
 */
export function loadConfig(env: Env = process.env): AppConfig {
  const parsed = envSchema.safeParse(normalizeEnv(env));
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => {
      const name = issue.path[0];
      return typeof name === 'string' ? `${name}: ${issue.message}` : issue.message;
    });
    throw new ConfigError(problems);
  }

  const data = parsed.data;
  const languages =
    data.MONIKI_LANGUAGES === ''
      ? []
      : data.MONIKI_LANGUAGES.split(',').map((entry) => entry.trim().toLowerCase());

  const config: AppConfig = {
    databaseUrl: data.DATABASE_URL,
    baseUrl: data.BASE_URL,
    secretKey: data.SECRET_KEY,
    storage: data.STORAGE,
    s3:
      data.STORAGE === 's3'
        ? {
            endpoint: requireValue(data.S3_ENDPOINT, 'S3_ENDPOINT'),
            bucket: requireValue(data.S3_BUCKET, 'S3_BUCKET'),
            accessKey: requireValue(data.S3_ACCESS_KEY, 'S3_ACCESS_KEY'),
            secretKey: requireValue(data.S3_SECRET_KEY, 'S3_SECRET_KEY'),
            region: requireValue(data.S3_REGION, 'S3_REGION'),
          }
        : null,
    mcpEnabled: data.MCP_ENABLED === 'true',
    languages,
    admin:
      data.MONIKI_ADMIN_EMAIL !== undefined && data.MONIKI_ADMIN_PASSWORD !== undefined
        ? { email: data.MONIKI_ADMIN_EMAIL, password: data.MONIKI_ADMIN_PASSWORD }
        : null,
    port: Number(data.PORT),
    logLevel: data.LOG_LEVEL,
    dataDir: data.DATA_DIR,
    maxUploadMb: Number(data.MAX_UPLOAD_MB),
    restoreMaxMb: Number(data.MONIKI_RESTORE_MAX_MB),
    maxCollabDocs: Number(data.COLLAB_MAX_DOCS),
  };

  return deepFreeze(config);
}
