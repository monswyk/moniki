import { describe, expect, it } from 'vitest';
import { ConfigError, type Env, loadConfig } from '../../src/server/config.js';

function validEnv(): Env {
  return {
    DATABASE_URL: 'sqlite:/data/moniki.db',
    BASE_URL: 'https://wiki.example.com',
    SECRET_KEY: 'a'.repeat(32),
  };
}

function configProblems(env: Env): string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      return [...error.problems];
    }
    throw error;
  }
  throw new Error('expected loadConfig to throw ConfigError');
}

function problemsFor(overrides: Env): string[] {
  return configProblems({ ...validEnv(), ...overrides });
}

describe('loadConfig', () => {
  it('parses a valid minimal environment with the spec defaults', () => {
    const config = loadConfig(validEnv());

    expect(config.databaseUrl).toBe('sqlite:/data/moniki.db');
    expect(config.baseUrl).toBe('https://wiki.example.com');
    expect(config.secretKey).toBe('a'.repeat(32));
    expect(config.storage).toBe('fs');
    expect(config.s3).toBeNull();
    expect(config.mcpEnabled).toBe(true);
    expect(config.languages).toEqual([]);
    expect(config.admin).toBeNull();
    expect(config.port).toBe(3000);
    expect(config.logLevel).toBe('info');
    expect(config.dataDir).toBe('/data');
    expect(config.maxCollabDocs).toBe(200);
  });

  it('returns a frozen configuration', () => {
    const config = loadConfig(validEnv());

    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.languages)).toBe(true);
    expect(() => {
      (config as { port: number }).port = 1;
    }).toThrow(TypeError);
  });

  it.each(['DATABASE_URL', 'BASE_URL', 'SECRET_KEY'])('names %s when it is missing', (name) => {
    const env = validEnv();
    delete env[name];

    expect(configProblems(env)).toEqual([expect.stringContaining(name)]);
  });

  it('treats blank values as unset', () => {
    expect(problemsFor({ DATABASE_URL: '   ' })).toEqual([expect.stringContaining('DATABASE_URL')]);
    const config = loadConfig({ ...validEnv(), PORT: '', STORAGE: '', MCP_ENABLED: '' });
    expect(config.port).toBe(3000);
    expect(config.storage).toBe('fs');
    expect(config.mcpEnabled).toBe(true);
  });

  it('rejects an invalid BASE_URL', () => {
    expect(problemsFor({ BASE_URL: 'not-a-url' })).toEqual(['BASE_URL: must be a valid URL']);
  });

  it('rejects a SECRET_KEY shorter than 32 characters', () => {
    expect(problemsFor({ SECRET_KEY: 'x'.repeat(31) })).toEqual([
      'SECRET_KEY: must be at least 32 characters',
    ]);
  });

  it('accepts a SECRET_KEY of exactly 32 characters', () => {
    expect(loadConfig({ ...validEnv(), SECRET_KEY: 'x'.repeat(32) }).secretKey).toHaveLength(32);
  });

  it.each(['yes', '1', 'nope'])('rejects MCP_ENABLED value %s', (value) => {
    expect(problemsFor({ MCP_ENABLED: value })).toEqual([expect.stringContaining('MCP_ENABLED')]);
  });

  it('parses MCP_ENABLED case-insensitively', () => {
    expect(loadConfig({ ...validEnv(), MCP_ENABLED: 'FALSE' }).mcpEnabled).toBe(false);
    expect(loadConfig({ ...validEnv(), MCP_ENABLED: 'True' }).mcpEnabled).toBe(true);
  });

  it.each(['0', '70000', 'abc', '1.5'])('rejects PORT value %s', (value) => {
    expect(problemsFor({ PORT: value })).toEqual([expect.stringContaining('PORT')]);
  });

  it('parses a valid PORT', () => {
    expect(loadConfig({ ...validEnv(), PORT: '8080' }).port).toBe(8080);
  });

  it.each(['0', 'abc', '-5', '1.5'])('rejects COLLAB_MAX_DOCS value %s', (value) => {
    expect(problemsFor({ COLLAB_MAX_DOCS: value })).toEqual([
      expect.stringContaining('COLLAB_MAX_DOCS'),
    ]);
  });

  it('parses a valid COLLAB_MAX_DOCS', () => {
    expect(loadConfig({ ...validEnv(), COLLAB_MAX_DOCS: '20' }).maxCollabDocs).toBe(20);
  });

  it('rejects an unknown LOG_LEVEL', () => {
    expect(problemsFor({ LOG_LEVEL: 'verbose' })).toEqual([expect.stringContaining('LOG_LEVEL')]);
  });

  it('accepts every pino level', () => {
    for (const level of ['fatal', 'error', 'warn', 'info', 'debug', 'trace']) {
      expect(loadConfig({ ...validEnv(), LOG_LEVEL: level }).logLevel).toBe(level);
    }
  });

  it('parses MONIKI_LANGUAGES into lower-case codes', () => {
    expect(loadConfig({ ...validEnv(), MONIKI_LANGUAGES: 'de,es' }).languages).toEqual([
      'de',
      'es',
    ]);
    expect(loadConfig({ ...validEnv(), MONIKI_LANGUAGES: 'de, FR' }).languages).toEqual([
      'de',
      'fr',
    ]);
  });

  it.each(['deutsch', 'd,es', 'de,'])('rejects invalid MONIKI_LANGUAGES value %s', (value) => {
    expect(problemsFor({ MONIKI_LANGUAGES: value })).toEqual([
      expect.stringContaining('MONIKI_LANGUAGES'),
    ]);
  });

  it('rejects an incomplete admin pair in both directions', () => {
    expect(problemsFor({ MONIKI_ADMIN_EMAIL: 'admin@example.com' })).toEqual([
      'MONIKI_ADMIN_PASSWORD: required when MONIKI_ADMIN_EMAIL is set',
    ]);
    expect(problemsFor({ MONIKI_ADMIN_PASSWORD: 'long-enough-pass' })).toEqual([
      'MONIKI_ADMIN_EMAIL: required when MONIKI_ADMIN_PASSWORD is set',
    ]);
  });

  it('rejects an admin password shorter than 12 characters and an invalid email', () => {
    expect(
      problemsFor({ MONIKI_ADMIN_EMAIL: 'admin@example.com', MONIKI_ADMIN_PASSWORD: 'short' }),
    ).toEqual(['MONIKI_ADMIN_PASSWORD: must be at least 12 characters']);
    expect(
      problemsFor({ MONIKI_ADMIN_EMAIL: 'nope', MONIKI_ADMIN_PASSWORD: 'long-enough-pass' }),
    ).toEqual(['MONIKI_ADMIN_EMAIL: must be a valid email address']);
  });

  it('accepts a complete admin pair', () => {
    const config = loadConfig({
      ...validEnv(),
      MONIKI_ADMIN_EMAIL: 'admin@example.com',
      MONIKI_ADMIN_PASSWORD: 'long-enough-pass',
    });
    expect(config.admin).toEqual({
      email: 'admin@example.com',
      password: 'long-enough-pass',
    });
  });

  it('rejects STORAGE=s3 when any S3_* variable is missing', () => {
    const problems = problemsFor({ STORAGE: 's3' });

    expect(problems).toEqual([
      'S3_ENDPOINT: required when STORAGE is s3',
      'S3_BUCKET: required when STORAGE is s3',
      'S3_ACCESS_KEY: required when STORAGE is s3',
      'S3_SECRET_KEY: required when STORAGE is s3',
      'S3_REGION: required when STORAGE is s3',
    ]);
  });

  it('accepts STORAGE=s3 with all S3_* variables and exposes them', () => {
    const config = loadConfig({
      ...validEnv(),
      STORAGE: 's3',
      S3_ENDPOINT: 'https://s3.example.com',
      S3_BUCKET: 'moniki',
      S3_ACCESS_KEY: 'access-key',
      S3_SECRET_KEY: 'secret-key',
      S3_REGION: 'eu-central-1',
    });

    expect(config.storage).toBe('s3');
    expect(config.s3).toEqual({
      endpoint: 'https://s3.example.com',
      bucket: 'moniki',
      accessKey: 'access-key',
      secretKey: 'secret-key',
      region: 'eu-central-1',
    });
  });

  it('ignores S3_* variables when storage is fs', () => {
    const config = loadConfig({ ...validEnv(), S3_BUCKET: 'unused' });
    expect(config.storage).toBe('fs');
    expect(config.s3).toBeNull();
  });

  it('rejects an unknown STORAGE value', () => {
    expect(problemsFor({ STORAGE: 'gcs' })).toEqual(['STORAGE: must be fs or s3']);
  });

  it('never includes secret values in the error text', () => {
    const dbPassword = 'canary-db-password-0123456789';
    const shortSecret = 'canary-secret-0123456789';
    const shortAdminPassword = 'canary-pw-0';
    const s3AccessKey = 'canary-s3-access-key-0123456789';
    const s3SecretKey = 'canary-s3-secret-0123456789';
    const invalidBaseUrl = 'canary-base-url-0123456789';

    const problems = problemsFor({
      DATABASE_URL: `postgres://user:${dbPassword}@db.example.com:5432/db`,
      BASE_URL: invalidBaseUrl,
      SECRET_KEY: shortSecret,
      STORAGE: 's3',
      S3_ENDPOINT: 'https://s3.example.com',
      S3_BUCKET: 'moniki',
      S3_ACCESS_KEY: s3AccessKey,
      S3_SECRET_KEY: s3SecretKey,
      MONIKI_ADMIN_EMAIL: 'admin@example.com',
      MONIKI_ADMIN_PASSWORD: shortAdminPassword,
    });

    expect(problems).toEqual([
      'BASE_URL: must be a valid URL',
      'SECRET_KEY: must be at least 32 characters',
      'MONIKI_ADMIN_PASSWORD: must be at least 12 characters',
      'S3_REGION: required when STORAGE is s3',
    ]);

    const errorText = problems.join('\n');
    for (const secret of [dbPassword, shortSecret, shortAdminPassword, s3AccessKey, s3SecretKey]) {
      expect(errorText).not.toContain(secret);
    }
  });

  it('names every problem in one line per problem', () => {
    const problems = problemsFor({
      BASE_URL: 'nope',
      SECRET_KEY: 'short',
      PORT: 'abc',
      LOG_LEVEL: 'loud',
    });

    expect(problems).toHaveLength(4);
    expect(problems.map((line) => line.split(':')[0])).toEqual([
      'BASE_URL',
      'SECRET_KEY',
      'PORT',
      'LOG_LEVEL',
    ]);
  });

  // Card L1 (AGPL-3.0 section 13): the footer link address.
  it('defaults sourceUrl to the upstream repository', () => {
    expect(loadConfig(validEnv()).sourceUrl).toBe('https://github.com/monswyk/moniki');
  });

  it('honours SOURCE_URL so modified versions can name their own source', () => {
    const config = loadConfig({ ...validEnv(), SOURCE_URL: 'https://code.example.org/moniki' });
    expect(config.sourceUrl).toBe('https://code.example.org/moniki');
  });

  it('rejects a SOURCE_URL that is not an http(s) URL', () => {
    expect(problemsFor({ SOURCE_URL: 'not a url' })).toEqual([
      'SOURCE_URL: must be an http(s) URL',
    ]);
  });
});
