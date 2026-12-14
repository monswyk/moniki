import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AppConfig } from '../config.js';
import {
  assertStorageKey,
  type PutResult,
  type StorageAdapter,
  type StorageInput,
} from './types.js';

/**
 * Filesystem storage adapter (card 21, docs/spec/01 `STORAGE=fs`). Objects
 * live under `${DATA_DIR}/files/<tenantId>/<aa>/<key>`; the <aa> shard
 * segment is part of the key itself (see storage/types.ts), so the physical
 * path is just `files/<storage key>`.
 *
 * Writes go to a uniquely named temp file in the target directory and are
 * renamed into place, so a reader never observes a partial object — a crash
 * leaves either the old file or none, never half a file. The SHA-256 is
 * computed while streaming, so large uploads never need the bytes in memory
 * twice.
 */
export class FsStorage implements StorageAdapter {
  private readonly rootDir: string;

  constructor(dataDir: string) {
    this.rootDir = join(dataDir, 'files');
  }

  /** The physical path of a key; rejects anything but a safe storage key. */
  private pathFor(key: string): string {
    assertStorageKey(key);
    return join(this.rootDir, key);
  }

  async put(key: string, source: StorageInput): Promise<PutResult> {
    const finalPath = this.pathFor(key);
    await mkdir(dirname(finalPath), { recursive: true });
    const tempPath = `${finalPath}.${randomBytes(8).toString('hex')}.tmp`;
    const hash = createHash('sha256');
    let size = 0;
    try {
      const counting = Buffer.isBuffer(source) ? Readable.from(source) : source;
      counting.on('data', (chunk: Buffer) => {
        size += chunk.length;
        hash.update(chunk);
      });
      await pipeline(counting, createWriteStream(tempPath));
      await rename(tempPath, finalPath);
    } catch (err) {
      // Best-effort cleanup; the failed temp file must never linger.
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw err;
    }
    return { size, sha256: hash.digest('hex') };
  }

  get(key: string): Readable {
    return createReadStream(this.pathFor(key));
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }

  async exists(key: string): Promise<boolean> {
    // Validate outside the try: an invalid key must surface as an error,
    // only a failing stat means "not there".
    const path = this.pathFor(key);
    try {
      const info = await stat(path);
      return info.isFile();
    } catch {
      return false;
    }
  }
}

/**
 * Builds the storage adapter chosen by `STORAGE`. The `s3` adapter arrives in
 * a later card and replaces the throw below; until then an instance that
 * configures S3 must fail at startup instead of storing data somewhere the
 * operator did not ask for.
 */
export function createStorage(config: AppConfig): StorageAdapter {
  if (config.storage === 's3') {
    throw new Error('S3 storage is not available in this version');
  }
  return new FsStorage(config.dataDir);
}
