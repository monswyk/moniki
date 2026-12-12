import { describe, expect, it } from 'vitest';
import { DatabaseUrlError, parseDatabaseUrl } from '../../src/server/db/dialect.js';

describe('parseDatabaseUrl', () => {
  it('parses postgres:// urls', () => {
    expect(parseDatabaseUrl('postgres://user:***@db.internal:5432/moniki')).toEqual({
      kind: 'postgres',
      url: 'postgres://user:***@db.internal:5432/moniki',
      maxConnections: 10,
    });
  });

  it('accepts the postgresql:// alias', () => {
    expect(parseDatabaseUrl('postgresql://user@db/moniki')).toEqual({
      kind: 'postgres',
      url: 'postgresql://user@db/moniki',
      maxConnections: 10,
    });
  });

  it('parses mysql:// urls', () => {
    expect(parseDatabaseUrl('mysql://user:***@db:3306/moniki')).toEqual({
      kind: 'mysql',
      url: 'mysql://user:***@db:3306/moniki',
      maxConnections: 10,
    });
  });

  it('maps mariadb:// onto the mysql driver url', () => {
    expect(parseDatabaseUrl('mariadb://user:***@db:3307/moniki')).toEqual({
      kind: 'mysql',
      url: 'mysql://user:***@db:3307/moniki',
      maxConnections: 10,
    });
  });

  it('parses a sqlite file path', () => {
    expect(parseDatabaseUrl('sqlite:/data/moniki.db')).toEqual({
      kind: 'sqlite',
      path: '/data/moniki.db',
    });
  });

  it('parses sqlite::memory:', () => {
    expect(parseDatabaseUrl('sqlite::memory:')).toEqual({ kind: 'sqlite', path: ':memory:' });
  });

  it('rejects an unsupported scheme with a clear message that hides credentials', () => {
    expect(() => parseDatabaseUrl('redis://user:***@cache:6379/0')).toThrow(DatabaseUrlError);
    try {
      parseDatabaseUrl('redis://user:***@cache:6379/0');
      expect.unreachable('expected a DatabaseUrlError');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('redis');
      expect(message).not.toContain('s3cr3t');
      expect(message).not.toContain('cache');
    }
  });

  it.each([
    ['', /empty/i],
    ['oracle://db/x', /scheme "oracle"/],
    ['not a url', /no recognised scheme/i],
    ['postgresql:', /requires "\/\/"/],
    ['postgres://', /must include a host/],
    ['mysql://', /must include a host/],
    ['sqlite:', /file path or ":memory:"/],
  ])('rejects %j', (url, pattern) => {
    expect(() => parseDatabaseUrl(url)).toThrow(DatabaseUrlError);
    expect(() => parseDatabaseUrl(url)).toThrow(pattern);
  });
});
