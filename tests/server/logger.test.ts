import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/server/config.js';
import { createLogger } from '../../src/server/logger.js';

interface CaptureStream {
  readonly lines: string[];
  write(message: string): void;
}

function captureStream(): CaptureStream {
  const lines: string[] = [];
  return {
    lines,
    write(message: string) {
      lines.push(message);
    },
  };
}

function testConfig(logLevel = 'info') {
  return loadConfig({
    DATABASE_URL: 'postgres://placeholder@127.0.0.1:1/placeholder',
    BASE_URL: 'https://wiki.example.com',
    SECRET_KEY: 'a'.repeat(32),
    LOG_LEVEL: logLevel,
  });
}

describe('createLogger', () => {
  it('writes JSON records to the given stream at the configured level', () => {
    const stream = captureStream();
    const logger = createLogger(testConfig('debug'), stream);

    logger.debug({ probe: true }, 'debug record');

    expect(stream.lines).toHaveLength(1);
    const record = JSON.parse(stream.lines[0]!) as Record<string, unknown>;
    expect(record.level).toBe(20);
    expect(record.msg).toBe('debug record');
    expect(record.probe).toBe(true);
  });

  it('does not emit records below the configured level', () => {
    const stream = captureStream();
    const logger = createLogger(testConfig('warn'), stream);

    logger.info('hidden');

    expect(stream.lines).toHaveLength(0);
  });

  it('redacts authorization, cookie, password and token fields', () => {
    const stream = captureStream();
    const logger = createLogger(testConfig(), stream);

    logger.info(
      {
        req: {
          method: 'POST',
          headers: { authorization: 'Bearer top-secret', cookie: 'session=abc' },
        },
        body: { password: 'user-password-1', token: 'api-token-1', content: 'kept' },
      },
      'request probe',
    );

    const line = stream.lines[0]!;
    expect(line).not.toContain('top-secret');
    expect(line).not.toContain('session=abc');
    expect(line).not.toContain('user-password-1');
    expect(line).not.toContain('api-token-1');

    const record = JSON.parse(line) as {
      req: { method: string; headers: Record<string, string> };
      body: { password: string; token: string; content: string };
    };
    expect(record.req.headers.authorization).toBe('[REDACTED]');
    expect(record.req.headers.cookie).toBe('[REDACTED]');
    expect(record.body.password).toBe('[REDACTED]');
    expect(record.body.token).toBe('[REDACTED]');
    expect(record.req.method).toBe('POST');
    expect(record.body.content).toBe('kept');
  });
});
