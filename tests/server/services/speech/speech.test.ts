import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { ConfigError, loadConfig, speechEndpointUrl } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database, ObjectRole, TenantRole } from '../../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import { ServiceError } from '../../../../src/server/services/errors.js';
import {
  requestTranscription,
  resetSpeechConcurrency,
  SPEECH_MAX_AUDIO_BYTES,
  speechServices,
} from '../../../../src/server/services/speech/speech.js';
import { testDb } from '../../../db/helpers.js';
import { makeContext, testEnv } from '../helpers.js';

const PASSWORD = 'correct-' + 'horse-speech';
const SPEECH_KEY = 'super-' + 'secret-speech-key';
const TRANSCRIPT = 'the quick brown transcript';
const ENDPOINT_MARKER = 'endpoint-detail-marker';

/** Minimal headers that file-type detects for each accepted audio kind. */
const WEBM_BYTES = Buffer.concat([
  Buffer.from(
    '1a45dfa3a34286810142f7810142f2810442f381084282847765626d428781024285810218538067',
    'hex',
  ),
  Buffer.alloc(64, 7),
]);
const OGG_BYTES = Buffer.concat([
  Buffer.from('OggS'),
  Buffer.from([0, 0x01]),
  Buffer.alloc(20),
  Buffer.from([3, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]),
  Buffer.alloc(50),
]);
const WAV_BYTES = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.alloc(4),
  Buffer.from('WAVEfmt '),
  Buffer.alloc(40),
]);
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0,
  0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0,
]);

// ---------------------------------------------------------------------------
// Mock speech endpoint (loopback HTTP; the suite never reaches the network).
// ---------------------------------------------------------------------------

interface MockCall {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  fields: Record<string, string>;
  file?: { filename?: string; contentType?: string; data: Buffer };
}

interface MockEndpoint {
  baseUrl: string;
  calls: MockCall[];
  setBehavior(behavior: (res: ServerResponse, release: () => void) => void): void;
  releaseAll(): void;
  close(): Promise<void>;
}

function parseMultipartBody(
  body: Buffer,
  contentType: string,
): {
  fields: Record<string, string>;
  file?: { filename?: string; contentType?: string; data: Buffer };
} {
  const boundary = /boundary=([^\s;]+)/.exec(contentType)?.[1] ?? '';
  const fields: Record<string, string> = {};
  let file: { filename?: string; contentType?: string; data: Buffer } | undefined;
  const sections = body
    .toString('binary')
    .split(`--${boundary}`)
    .filter((section) => section.trim() !== '' && section.trim() !== '--');
  for (const section of sections) {
    const headerEnd = section.indexOf('\r\n\r\n');
    if (headerEnd === -1) {
      continue;
    }
    const headers = section.slice(0, headerEnd);
    let data = section.slice(headerEnd + 4);
    if (data.endsWith('\r\n')) {
      data = data.slice(0, -2);
    }
    const raw = Buffer.from(data, 'binary');
    const name = /name="([^"]*)"/.exec(headers)?.[1] ?? '';
    const filename = /filename="([^"]*)"/.exec(headers)?.[1];
    const partType = /content-type:\s*([^\r\n]*)/i.exec(headers)?.[1]?.trim();
    if (filename !== undefined) {
      file = { filename, contentType: partType, data: raw };
    } else {
      fields[name] = raw.toString('utf8');
    }
  }
  return { fields, file };
}

async function startMockEndpoint(): Promise<MockEndpoint> {
  const calls: MockCall[] = [];
  let behavior = (_res: ServerResponse, release: () => void) => release();
  const pending: Array<() => void> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const parsed = parseMultipartBody(
        Buffer.concat(chunks),
        String(req.headers['content-type'] ?? ''),
      );
      calls.push({ url: req.url ?? '', headers: req.headers, ...parsed });
      const release = () => {
        if (res.headersSent || res.writableEnded) {
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: `  ${TRANSCRIPT}  ` }));
      };
      pending.push(release);
      behavior(res, release);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    setBehavior(next) {
      behavior = next;
    },
    releaseAll() {
      for (const release of pending.splice(0)) {
        release();
      }
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

function answer(status: number, body: string) {
  return (res: ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  };
}

/** The mock answers nothing until the test releases it (timeout/parallel). */
function hold() {
  return (_res: ServerResponse, _release: () => void) => undefined;
}

function jsonResponse(text: string) {
  return (res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text }));
  };
}

// ---------------------------------------------------------------------------
// World: migrated database plus app over the mock endpoint.
// ---------------------------------------------------------------------------

async function openTest(extraEnv: Record<string, string> = {}) {
  const handle: DatabaseHandle = await testDb();
  const dataDir = await mkdtemp(join(tmpdir(), 'moniki-speech-'));
  const app = buildApp(loadConfig({ ...testEnv(), DATA_DIR: dataDir, ...extraEnv }), {
    db: handle,
    migrate: false,
  });
  return { handle, db: handle.db, app, dataDir };
}

type TestApp = Awaited<ReturnType<typeof openTest>>['app'];

async function seedTenant(db: Kysely<Database>, key: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('tenants')
    .values({
      id,
      key,
      name: `Tenant ${key}`,
      status: 'active',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedUser(db: Kysely<Database>, email: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: email.toLowerCase(),
      name: email,
      password_hash: await hashPassword(PASSWORD),
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedMembership(
  db: Kysely<Database>,
  tenantId: string,
  userId: string,
  role: TenantRole,
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('tenant_members', {
      id: newId(),
      user_id: userId,
      role,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

async function seedBook(db: Kysely<Database>, tenantId: string): Promise<string> {
  const projectId = newId();
  const organizationId = newId();
  await scoped(db, tenantId)
    .insertInto('organizations', {
      id: organizationId,
      key: `org-${projectId.slice(0, 8)}`,
      name: 'Org',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  await scoped(db, tenantId)
    .insertInto('projects', {
      id: projectId,
      organization_id: organizationId,
      key: `proj-${projectId.slice(0, 8)}`,
      name: 'Project',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  const bookId = newId();
  await scoped(db, tenantId)
    .insertInto('books', {
      id: bookId,
      project_id: projectId,
      name: 'Book',
      position: 1024,
      is_public: false,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return bookId;
}

async function seedPage(db: Kysely<Database>, tenantId: string, bookId: string): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('pages', {
      id,
      book_id: bookId,
      chapter_id: null,
      parent_page_id: null,
      title: 'Seeded page',
      slug: `page-${id.slice(0, 8)}`,
      content_json: '{"type":"doc","content":[]}',
      version: 1,
      status: 'published',
      position: 1024,
      deleted_at: null,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedGrant(
  db: Kysely<Database>,
  tenantId: string,
  objectId: string,
  userId: string,
  role: ObjectRole,
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('permissions', {
      id: newId(),
      object_type: 'book',
      object_id: objectId,
      principal_type: 'user',
      principal_id: userId,
      role,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

async function signIn(app: TestApp, email: string): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: PASSWORD },
  });
  const raw = (response.headers as Record<string, string | string[] | undefined>)['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined) {
    throw new Error('expected a set-cookie header');
  }
  return first.split(';')[0]!;
}

/** Named multipart body: text parts plus one `audio` file part. */
function multipartNamed(
  parts: Array<
    | { name: string; value: string }
    | { name: string; filename: string; contentType: string; bytes: Buffer }
  >,
) {
  const boundary = '----monikiSpeechTestBoundary';
  const chunks: Buffer[] = [];
  for (const part of parts) {
    if ('value' in part) {
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`,
        ),
      );
    } else {
      chunks.push(
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n` +
            `Content-Type: ${part.contentType}\r\n\r\n`,
        ),
      );
      chunks.push(part.bytes, Buffer.from('\r\n'));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

async function transcribe(
  app: TestApp,
  cookie: string,
  pageId: string,
  options: { language?: string; bytes?: Buffer; mimeType?: string } = {},
) {
  const parts: Parameters<typeof multipartNamed>[0] = [
    {
      name: 'audio',
      filename: 'recording',
      contentType: options.mimeType ?? 'audio/webm',
      bytes: options.bytes ?? WEBM_BYTES,
    },
    { name: 'pageId', value: pageId },
  ];
  if (options.language !== undefined) {
    parts.push({ name: 'language', value: options.language });
  }
  const body = multipartNamed(parts);
  return app.inject({
    method: 'POST',
    url: '/api/speech/transcribe',
    headers: { cookie, ...body.headers },
    payload: body.payload,
  });
}

interface World {
  handle: DatabaseHandle;
  db: Kysely<Database>;
  app: TestApp;
  editorCookie: string;
  readerCookie: string;
  outsiderCookie: string;
  pageId: string;
  otherTenantId: string;
  tenantId: string;
}

async function seedWorld(extraEnv: Record<string, string>): Promise<World> {
  const t = await openTest(extraEnv);
  const tenantId = await seedTenant(t.db, 'alpha');
  const otherTenantId = await seedTenant(t.db, 'beta');
  const bookId = await seedBook(t.db, tenantId);
  const pageId = await seedPage(t.db, tenantId, bookId);
  const editorId = await seedUser(t.db, 'editor@example.com');
  const readerId = await seedUser(t.db, 'reader@example.com');
  const outsiderId = await seedUser(t.db, 'outsider@example.com');
  await seedMembership(t.db, tenantId, editorId, 'user');
  await seedMembership(t.db, tenantId, readerId, 'user');
  await seedMembership(t.db, otherTenantId, outsiderId, 'user');
  await seedGrant(t.db, tenantId, bookId, editorId, 'editor');
  await seedGrant(t.db, tenantId, bookId, readerId, 'reader');
  return {
    handle: t.handle,
    db: t.db,
    app: t.app,
    editorCookie: await signIn(t.app, 'editor@example.com'),
    readerCookie: await signIn(t.app, 'reader@example.com'),
    outsiderCookie: await signIn(t.app, 'outsider@example.com'),
    pageId,
    tenantId,
    otherTenantId,
  };
}

function serviceError(response: { json(): unknown }): { code: string } {
  return (response.json() as { error: { code: string } }).error;
}

describe('speech endpoint URL derivation', () => {
  it('accepts the base with and without a trailing slash and /v1', () => {
    const expected = 'http://speech.example.com:9000/v1/audio/transcriptions';
    expect(speechEndpointUrl('http://speech.example.com:9000')).toBe(expected);
    expect(speechEndpointUrl('http://speech.example.com:9000/')).toBe(expected);
    expect(speechEndpointUrl('http://speech.example.com:9000/v1')).toBe(expected);
    expect(speechEndpointUrl('http://speech.example.com:9000/v1/')).toBe(expected);
    expect(speechEndpointUrl('https://api.example.com/v1/')).toBe(
      'https://api.example.com/v1/audio/transcriptions',
    );
  });

  it('turns STT_URL on and off and derives the address into config.speech', () => {
    const off = loadConfig({ ...testEnv() });
    expect(off.speech).toBeNull();
    expect(off.speechMaxSeconds).toBe(120);
    const on = loadConfig({
      ...testEnv(),
      STT_URL: 'http://h:1234/v1/',
      STT_MODEL: 'whisper-1',
      STT_API_KEY: SPEECH_KEY,
    });
    expect(on.speech).toEqual({
      endpointUrl: 'http://h:1234/v1/audio/transcriptions',
      model: 'whisper-1',
      apiKey: SPEECH_KEY,
    });
  });

  it('rejects STT_URL without STT_MODEL with a clear message', () => {
    expect(() => loadConfig({ ...testEnv(), STT_URL: 'http://h:9' })).toThrow(ConfigError);
    try {
      loadConfig({ ...testEnv(), STT_URL: 'http://h:9' });
    } catch (error) {
      expect((error as ConfigError).problems.join('\n')).toContain('STT_MODEL');
    }
  });

  it('bounds STT_MAX_SECONDS to integers 5-600', () => {
    expect(() =>
      loadConfig({ ...testEnv(), STT_URL: 'http://h:9', STT_MODEL: 'm', STT_MAX_SECONDS: '4' }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ ...testEnv(), STT_URL: 'http://h:9', STT_MODEL: 'm', STT_MAX_SECONDS: '601' }),
    ).toThrow(ConfigError);
    expect(
      loadConfig({ ...testEnv(), STT_URL: 'http://h:9', STT_MODEL: 'm', STT_MAX_SECONDS: '600' })
        .speechMaxSeconds,
    ).toBe(600);
  });
});

describe('speech services over HTTP', () => {
  let mock: MockEndpoint;

  beforeAll(async () => {
    mock = await startMockEndpoint();
  });

  afterEach(async () => {
    mock.calls.length = 0;
    mock.setBehavior((_res, release) => release());
    mock.releaseAll();
    resetSpeechConcurrency();
  });

  let world: World;

  beforeEach(async () => {
    world = await seedWorld({
      STT_URL: `${mock.baseUrl}/v1/`,
      STT_MODEL: 'whisper-1',
      STT_API_KEY: SPEECH_KEY,
      STT_MAX_SECONDS: '77',
    });
  });

  afterEach(async () => {
    await world.handle.db.destroy();
    await world.app.close();
  });

  it('speech.status reports enabled and maxSeconds without any endpoint detail', async () => {
    const response = await world.app.inject({
      method: 'GET',
      url: '/api/speech/status',
      headers: { cookie: world.editorCookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ enabled: true, maxSeconds: 77 });
    const raw = response.body;
    expect(raw).not.toContain('127.0.0.1');
    expect(raw).not.toContain('whisper-1');
    expect(raw).not.toContain(SPEECH_KEY);
  });

  it('status answers 401 without a session', async () => {
    const response = await world.app.inject({ method: 'GET', url: '/api/speech/status' });
    expect(response.statusCode).toBe(401);
  });

  it('transcribes a webm recording and forwards model, language and auth', async () => {
    const response = await transcribe(world.app, world.editorCookie, world.pageId, {
      language: 'de',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ text: TRANSCRIPT });
    expect(mock.calls).toHaveLength(1);
    const call = mock.calls[0]!;
    expect(call.url).toBe('/v1/audio/transcriptions');
    expect(call.headers['authorization']).toBe(`Bearer ${SPEECH_KEY}`);
    expect(call.fields['model']).toBe('whisper-1');
    expect(call.fields['language']).toBe('de');
    expect(call.fields['response_format']).toBe('json');
    expect(call.file?.filename).toBe('audio.webm');
    expect(call.file?.data.equals(WEBM_BYTES)).toBe(true);
  });

  it('omits the language field when the client leaves it out', async () => {
    const response = await transcribe(world.app, world.editorCookie, world.pageId);
    expect(response.statusCode).toBe(200);
    const call = mock.calls[0]!;
    expect(call.fields['language']).toBeUndefined();
  });

  it('accepts a declared type with parameters such as ;codecs=opus', async () => {
    const response = await transcribe(world.app, world.editorCookie, world.pageId, {
      mimeType: 'audio/webm;codecs=opus',
    });
    expect(response.statusCode).toBe(200);
  });

  it('forwards ogg and wav content under matching extensions', async () => {
    const ogg = await transcribe(world.app, world.editorCookie, world.pageId, {
      mimeType: 'audio/ogg',
      bytes: OGG_BYTES,
    });
    expect(ogg.statusCode).toBe(200);
    expect(mock.calls[0]!.file?.filename).toBe('audio.ogg');
    const wav = await transcribe(world.app, world.editorCookie, world.pageId, {
      mimeType: 'audio/wav',
      bytes: WAV_BYTES,
    });
    expect(wav.statusCode).toBe(200);
    expect(mock.calls[1]!.file?.filename).toBe('audio.wav');
  });

  it('rejects content that is not the declared audio format', async () => {
    const response = await transcribe(world.app, world.editorCookie, world.pageId, {
      mimeType: 'audio/webm',
      bytes: PNG,
    });
    expect(response.statusCode).toBe(400);
    expect(serviceError(response).code).toBe('validation_error');
    expect(mock.calls).toHaveLength(0);
  });

  it('rejects a declared type outside the accepted set', async () => {
    const response = await transcribe(world.app, world.editorCookie, world.pageId, {
      mimeType: 'audio/flac',
    });
    expect(response.statusCode).toBe(400);
    expect(serviceError(response).code).toBe('validation_error');
  });

  it('cuts off a recording above 25 MB while reading', async () => {
    const oversized = Buffer.concat([
      WEBM_BYTES,
      Buffer.alloc(SPEECH_MAX_AUDIO_BYTES - WEBM_BYTES.length + 1, 7),
    ]);
    const response = await transcribe(world.app, world.editorCookie, world.pageId, {
      bytes: oversized,
    });
    expect(response.statusCode).toBe(413);
    expect(serviceError(response).code).toBe('file_too_large');
    expect(mock.calls).toHaveLength(0);
  });

  it('refuses a reader and reports other-tenant pages as not found', async () => {
    const forbidden = await transcribe(world.app, world.readerCookie, world.pageId);
    expect(forbidden.statusCode).toBe(403);
    expect(serviceError(forbidden).code).toBe('forbidden');

    const foreignBook = await seedBook(world.db, world.otherTenantId);
    const foreignPage = await seedPage(world.db, world.otherTenantId, foreignBook);
    const missing = await transcribe(world.app, world.editorCookie, foreignPage);
    expect(missing.statusCode).toBe(404);
    expect(serviceError(missing).code).toBe('not_found');
  });

  it('maps an endpoint 4xx to speech_rejected and a 5xx to speech_unavailable', async () => {
    mock.setBehavior(answer(400, JSON.stringify({ error: ENDPOINT_MARKER })));
    const rejected = await transcribe(world.app, world.editorCookie, world.pageId);
    expect(rejected.statusCode).toBe(502);
    expect(serviceError(rejected).code).toBe('speech_rejected');
    expect(rejected.body).not.toContain(ENDPOINT_MARKER);

    mock.setBehavior(answer(503, JSON.stringify({ error: ENDPOINT_MARKER })));
    const unavailable = await transcribe(world.app, world.editorCookie, world.pageId);
    expect(unavailable.statusCode).toBe(503);
    expect(serviceError(unavailable).code).toBe('speech_unavailable');
    expect(unavailable.body).not.toContain(ENDPOINT_MARKER);
  });
});

describe('speech against an app without STT configuration', () => {
  let world: World;

  beforeEach(async () => {
    world = await seedWorld({});
  });

  afterEach(async () => {
    await world.handle.db.destroy();
    await world.app.close();
  });

  it('reports the feature as off and refuses transcriptions', async () => {
    const status = await world.app.inject({
      method: 'GET',
      url: '/api/speech/status',
      headers: { cookie: world.editorCookie },
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ enabled: false, maxSeconds: 120 });

    const response = await transcribe(world.app, world.editorCookie, world.pageId);
    expect(response.statusCode).toBe(503);
    expect(serviceError(response).code).toBe('speech_unavailable');
  });
});

describe('requestTranscription against the mock endpoint', () => {
  let mock: MockEndpoint;

  beforeAll(async () => {
    mock = await startMockEndpoint();
  });

  afterEach(() => {
    mock.calls.length = 0;
    mock.setBehavior((_res, release) => release());
    mock.releaseAll();
  });

  afterAll(async () => {
    await mock.close();
  });

  const logLines: string[] = [];
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      logLines.push(chunk.toString());
      callback();
    },
  });
  const logger = pino({ level: 'warn' }, sink);

  function call(options: { language?: string; signal?: AbortSignal } = {}) {
    return requestTranscription({
      endpoint: {
        url: `${mock.baseUrl}/v1/audio/transcriptions`,
        model: 'whisper-1',
        apiKey: SPEECH_KEY,
      },
      logger,
      data: WEBM_BYTES,
      extension: 'webm',
      ...options,
    });
  }

  it('trims the transcript and returns an empty text unchanged', async () => {
    expect(await call()).toBe(TRANSCRIPT);
    mock.setBehavior(jsonResponse('   '));
    expect(await call()).toBe('');
  });

  it('maps the timeout signal to speech_unavailable', async () => {
    mock.setBehavior(hold());
    await expect(call({ signal: AbortSignal.timeout(60) })).rejects.toMatchObject({
      code: 'speech_unavailable',
      statusCode: 503,
    });
  });

  it('logs the shortened endpoint body but never key, audio or transcript', async () => {
    logLines.length = 0;
    mock.setBehavior(answer(500, JSON.stringify({ error: ENDPOINT_MARKER })));
    await expect(call()).rejects.toBeInstanceOf(ServiceError);
    const joined = logLines.join('');
    expect(joined).toContain(ENDPOINT_MARKER);
    expect(joined).not.toContain(SPEECH_KEY);

    logLines.length = 0;
    mock.setBehavior(jsonResponse(`  ${TRANSCRIPT}  `));
    expect(await call()).toBe(TRANSCRIPT);
    expect(logLines.join('')).not.toContain(TRANSCRIPT);
    expect(logLines.join('')).not.toContain(SPEECH_KEY);
  });
});

describe('speech parallel limit', () => {
  let mock: MockEndpoint;

  beforeAll(async () => {
    mock = await startMockEndpoint();
  });

  beforeEach(() => {
    resetSpeechConcurrency();
    mock.setBehavior(hold());
  });

  afterEach(() => {
    mock.calls.length = 0;
    mock.setBehavior((_res, release) => release());
    mock.releaseAll();
    resetSpeechConcurrency();
  });

  afterAll(async () => {
    await mock.close();
  });

  it('allows two transcriptions per user and rejects a third', async () => {
    const transcribeService = speechServices.find(
      (service) => service.name === 'speech.transcribe',
    );
    expect(transcribeService).toBeDefined();
    const ctx = makeContext({
      runtime: {
        ...makeContext().runtime,
        speech: {
          enabled: true,
          maxSeconds: 120,
          endpoint: {
            url: `${mock.baseUrl}/v1/audio/transcriptions`,
            model: 'whisper-1',
            apiKey: SPEECH_KEY,
          },
        },
      },
    });
    const input = {
      pageId: 'page-1',
      audio: { filename: 'recording', mimeType: 'audio/webm', data: WEBM_BYTES },
    };
    // The mock holds every response; this ticker releases each request the
    // instant it arrives (the content sniffing has a slow first call, so a
    // single upfront releaseAll could fire before the request is in flight).
    const ticker = setInterval(() => mock.releaseAll(), 40);
    try {
      // The handler runs without the permission checker here on purpose; the
      // parallel bookkeeping is independent of it.
      const first = transcribeService!.handler(ctx, input);
      const second = transcribeService!.handler(ctx, input);
      await expect(transcribeService!.handler(ctx, input)).rejects.toMatchObject({
        code: 'too_many_requests',
        statusCode: 429,
      });
      expect(await first).toEqual({ text: TRANSCRIPT });
      expect(await second).toEqual({ text: TRANSCRIPT });
    } finally {
      clearInterval(ticker);
    }
    // Slots are released: another transcription goes through again.
    mock.setBehavior((_res, release) => release());
    await expect(transcribeService!.handler(ctx, input)).resolves.toEqual({ text: TRANSCRIPT });
  }, 20_000);
});
