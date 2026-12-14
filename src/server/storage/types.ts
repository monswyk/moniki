import type { Readable } from 'node:stream';

/**
 * Storage adapters (docs/spec/01: `STORAGE=fs|s3`, files under
 * `${DATA_DIR}/files`). A storage key is a slash-separated relative path
 * `<tenantId>/<aa>/<objectKey>` where `aa` are the first two characters of
 * the object key — the shard segment keeps directories flat while dedupe can
 * still share one key across rows. Adapters never interpret the segments
 * beyond enforcing this safe shape (no traversal, no absolute paths).
 */

/** Result of a successful `put`: the stored byte count and its SHA-256. */
export interface PutResult {
  size: number;
  /** Lower-case hex digest of the stored bytes. */
  sha256: string;
}

/** What a caller may hand to `put` — a stream or an in-memory buffer. */
export type StorageInput = Readable | Buffer;

/**
 * Blob storage behind the attachment services. Keys are opaque paths; the
 * adapter decides how (and whether) they map onto a filesystem or bucket.
 */
export interface StorageAdapter {
  /** Stores `source` under `key` atomically and reports size and SHA-256. */
  put(key: string, source: StorageInput): Promise<PutResult>;
  /** Opens the stored object as a readable stream. */
  get(key: string): Readable;
  /** Removes the object; a missing object is not an error. */
  delete(key: string): Promise<void>;
  /** Whether the object currently exists. */
  exists(key: string): Promise<boolean>;
}

/** Shape every storage key must have before an adapter touches the backend. */
const STORAGE_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}\/[a-z0-9][a-z0-9-]{1,63}\/[\w][\w.-]{0,127}$/;

/** Throws on any key that is not a safe `<tenant>/<shard>/<object>` path. */
export function assertStorageKey(key: string): void {
  if (!STORAGE_KEY_PATTERN.test(key)) {
    throw new Error(`Invalid storage key "${key}" (expected <tenantId>/<shard>/<objectKey>)`);
  }
}
