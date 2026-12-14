import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../../src/server/config.js';
import { createStorage, FsStorage } from '../../../src/server/storage/fs.js';
import { testEnv } from '../services/helpers.js';

const KEY = 'tenant-1/ab/object-1';
const BYTES = Buffer.from('moniki attachment bytes, twice counted, once stored.');

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

describe('FsStorage', () => {
  let dir: string;
  let storage: FsStorage;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'moniki-fs-storage-'));
    storage = new FsStorage(dir);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('stores under DATA_DIR/files/<key> and reports size and sha256', async () => {
    const result = await storage.put(KEY, BYTES);
    expect(result).toEqual({
      size: BYTES.length,
      sha256: createHash('sha256').update(BYTES).digest('hex'),
    });
    const stored = await readFile(join(dir, 'files', 'tenant-1', 'ab', 'object-1'));
    expect(stored.equals(BYTES)).toBe(true);
  });

  it('accepts a stream and hashes what it streamed', async () => {
    const result = await storage.put(
      KEY,
      Readable.from([BYTES.subarray(0, 10), BYTES.subarray(10)]),
    );
    expect(result.size).toBe(BYTES.length);
    expect(result.sha256).toBe(createHash('sha256').update(BYTES).digest('hex'));
    expect((await collect(storage.get(KEY))).equals(BYTES)).toBe(true);
  });

  it('reports exists, reads back and deletes idempotently', async () => {
    expect(await storage.exists(KEY)).toBe(false);
    await storage.put(KEY, BYTES);
    expect(await storage.exists(KEY)).toBe(true);
    expect((await collect(storage.get(KEY))).equals(BYTES)).toBe(true);
    await storage.delete(KEY);
    expect(await storage.exists(KEY)).toBe(false);
    await expect(storage.delete(KEY)).resolves.toBeUndefined();
  });

  it('leaves no partial file when the source stream fails', async () => {
    const broken = new Readable({
      read() {
        this.push(BYTES.subarray(0, 5));
        this.destroy(new Error('source died mid-stream'));
      },
    });
    await expect(storage.put(KEY, broken)).rejects.toThrow('source died mid-stream');
    const shardDir = join(dir, 'files', 'tenant-1', 'ab');
    expect(await readdir(shardDir)).toEqual([]);
    expect(await storage.exists(KEY)).toBe(false);
  });

  it('cleans up the temp file when the final rename fails', async () => {
    // A directory cannot be replaced by a file via rename — the put must
    // still remove its temp file instead of littering the shard directory.
    const shardDir = join(dir, 'files', 'tenant-1', 'ab');
    await mkdir(shardDir, { recursive: true });
    await writeFile(join(shardDir, 'marker'), 'x');
    await mkdir(join(shardDir, 'object-1'));
    await expect(storage.put(KEY, BYTES)).rejects.toThrow();
    const leftovers = (await readdir(shardDir)).sort();
    expect(leftovers).toEqual(['marker', 'object-1']);
  });

  it('refuses keys that are not <tenant>/<shard>/<object> paths', async () => {
    const bad = [
      '../escape',
      'tenant-1/../../escape',
      'tenant-1/ab/../cd',
      '/abs/olute/key',
      'Tenant-1/ab/object-1',
      'tenant-1/ab/',
      'no-slash-here',
    ];
    for (const key of bad) {
      await expect(storage.put(key, BYTES)).rejects.toThrow(/Invalid storage key/);
      await expect(storage.exists(key)).rejects.toThrow(/Invalid storage key/);
      await expect(storage.delete(key)).rejects.toThrow(/Invalid storage key/);
      expect(() => storage.get(key)).toThrow(/Invalid storage key/);
    }
  });
});

describe('createStorage', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'moniki-fs-create-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('builds the filesystem adapter for the default STORAGE=fs', () => {
    const config = loadConfig({ ...testEnv(), DATA_DIR: dir });
    expect(createStorage(config)).toBeInstanceOf(FsStorage);
  });

  it('refuses STORAGE=s3 with a clear message (the S3 card replaces this)', () => {
    const config = loadConfig({
      ...testEnv(),
      DATA_DIR: dir,
      STORAGE: 's3',
      S3_ENDPOINT: 'https://s3.example.invalid',
      S3_BUCKET: 'attachments',
      S3_ACCESS_KEY: 'key',
      S3_SECRET_KEY: 'secret',
      S3_REGION: 'eu-central-1',
    });
    expect(() => createStorage(config)).toThrow('S3 storage is not available in this version');
  });
});
