/**
 * Minimal ZIP central-directory reader for restore validation
 * (docs/spec/11 sections 2 and 7, card BR2). Reads only the End Of Central
 * Directory and the central directory — entry list and sizes come from the
 * archive's own directory, and file contents are streamed one entry at a
 * time from the raw file, so memory stays bounded regardless of archive size
 * (spec 11 section 8). ZIP64 end-of-central-directory records are honoured,
 * matching what zip-writer.ts is allowed to produce.
 *
 * Entry names are path-checked at open time: no absolute paths, no drive
 * letters, no backslashes and no `.` or `..` segments (zip-slip doctrine of
 * spec 11 section 2). The reader never materialises an entry name as a
 * filesystem path — it is only ever an archive-internal key.
 */
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { crc32, createInflateRaw } from 'node:zlib';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';

const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EXTRA_ID = 0x0001;
const EOCD_MIN_SIZE = 22;
const EOCD_SEARCH_SIZE = 66_000; // EOCD (22) + max comment (65535), rounded
const UINT32_MAX = 0xffffffff;
const UINT16_MAX = 0xffff;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

/** Thrown by `scanZipEntry` when an entry unpacks past the caller's
 * `maxUncompressed` cap — the declared size was too small (a forged header)
 * or the caller fed a file it should have skipped. Callers that skip
 * oversized entries (card V5 import) catch this instead of treating it as a
 * broken archive. */
export class ZipEntryCapError extends Error {}

/** One central-directory entry: sizes are the authoritative values written
 * after each entry's data descriptor. */
export interface ZipArchiveEntry {
  name: string;
  method: number;
  crc32: number;
  compressedSize: number;
  /** Declared uncompressed size; the zip-bomb guard uses it as the ceiling. */
  uncompressedSize: number;
  /** Offset of the local file header inside the file. */
  localHeaderOffset: number;
  /** Entry timestamp as epoch milliseconds decoded from the MS-DOS date/time
   * fields (UTC); null when the stamp is missing or not a real date
   * (card V5: imports take the archive's file dates where available). */
  mtimeMs: number | null;
}

/** Decodes MS-DOS date/time fields (as written by zip-writer's dosDateTime)
 * back to epoch milliseconds; returns null for stamps that are not a real
 * date (DOS month/day are 1-based; the epoch starts in 1980). */
function dosToEpochMs(date: number, time: number): number | null {
  const year = ((date >>> 9) & 0x7f) + 1980;
  const month = (date >>> 5) & 0x0f;
  const day = date & 0x1f;
  const hour = time >>> 11;
  const minute = (time >>> 5) & 0x3f;
  const second = (time & 0x1f) * 2;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 61) {
    return null;
  }
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  return Number.isNaN(ms) ? null : ms;
}

export interface ZipArchive {
  filePath: string;
  /** Entry name to metadata; insertion order is the central directory order. */
  entries: ReadonlyMap<string, ZipArchiveEntry>;
}

/** Rejects names that could escape a target directory or address the file
 * system directly (spec 11 section 2: "no unknown or unsafe paths"). */
export function isUnsafeEntryName(name: string): boolean {
  if (name.length === 0 || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) {
    return true;
  }
  if (name.includes('\\')) {
    return true;
  }
  return name.split('/').some((segment) => segment === '..' || segment === '.');
}

/** Directory entries (`name/`) carry no content; restore treats their
 * presence as corruption because BR1 never writes them. */
function isDirectoryEntry(entry: ZipArchiveEntry): boolean {
  return entry.name.endsWith('/');
}

/** Locates and parses the (possibly ZIP64) end-of-central-directory record. */
async function readEocd(
  handle: Awaited<ReturnType<typeof open>>,
  fileSize: number,
): Promise<{ entryCount: number; directorySize: number; directoryOffset: number }> {
  const searchStart = Math.max(0, fileSize - EOCD_SEARCH_SIZE);
  const searchLength = Math.min(fileSize, EOCD_SEARCH_SIZE);
  const tail = Buffer.alloc(searchLength);
  await handle.read(tail, 0, searchLength, searchStart);
  let eocdStart = -1;
  for (let i = tail.length - EOCD_MIN_SIZE; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD_SIG) {
      eocdStart = i;
      break;
    }
  }
  if (eocdStart === -1) {
    throw new Error('not a zip archive: end of central directory not found');
  }
  let entryCount = tail.readUInt16LE(eocdStart + 10);
  let directorySize = tail.readUInt32LE(eocdStart + 12);
  let directoryOffset = tail.readUInt32LE(eocdStart + 16);
  const needsZip64 =
    entryCount === UINT16_MAX || directorySize === UINT32_MAX || directoryOffset === UINT32_MAX;
  if (!needsZip64) {
    return { entryCount, directorySize, directoryOffset };
  }
  // ZIP64: the locator sits directly before the EOCD and points at the
  // 64-bit end-of-central-directory record.
  const locatorOffset = searchStart + eocdStart - 20;
  if (locatorOffset < 0) {
    throw new Error('zip64 end-of-central-directory locator missing');
  }
  const locator = Buffer.alloc(20);
  await handle.read(locator, 0, 20, locatorOffset);
  if (locator.readUInt32LE(0) !== ZIP64_EOCD_LOCATOR_SIG) {
    throw new Error('zip64 fields in end-of-central-directory without a locator');
  }
  const zip64EocdOffset = Number(locator.readBigUInt64LE(8));
  const zip64Eocd = Buffer.alloc(56);
  await handle.read(zip64Eocd, 0, 56, zip64EocdOffset);
  if (zip64Eocd.readUInt32LE(0) !== ZIP64_EOCD_SIG) {
    throw new Error('zip64 end-of-central-directory record not found');
  }
  return {
    entryCount: Number(zip64Eocd.readBigUInt64LE(32)),
    directorySize: Number(zip64Eocd.readBigUInt64LE(40)),
    directoryOffset: Number(zip64Eocd.readBigUInt64LE(48)),
  };
}

/** Extracts the 64-bit sizes from a ZIP64 extra field when present. */
function applyZip64Extra(
  extra: Buffer,
  entry: Pick<ZipArchiveEntry, 'compressedSize' | 'uncompressedSize' | 'localHeaderOffset'>,
  needCompressed: boolean,
  needUncompressed: boolean,
  needOffset: boolean,
): void {
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(cursor);
    const size = extra.readUInt16LE(cursor + 2);
    const bodyStart = cursor + 4;
    if (size > extra.length - bodyStart) {
      return;
    }
    if (headerId === ZIP64_EXTRA_ID) {
      let field = bodyStart;
      if (needUncompressed) {
        entry.uncompressedSize = Number(extra.readBigUInt64LE(field));
        field += 8;
      }
      if (needCompressed) {
        entry.compressedSize = Number(extra.readBigUInt64LE(field));
        field += 8;
      }
      if (needOffset) {
        entry.localHeaderOffset = Number(extra.readBigUInt64LE(field));
        field += 8;
      }
      return;
    }
    cursor = bodyStart + size;
  }
}

/** Reads the central directory: one record per stored file. Directory
 * entries (`name/`) are corruption for restore (BR1 never writes them) but
 * structure for a vault import, so `allowDirectoryEntries` opts them in
 * (card V5); they still never get streamed. */
async function readCentralDirectory(
  handle: Awaited<ReturnType<typeof open>>,
  directoryOffset: number,
  directorySize: number,
  entryCount: number,
  allowDirectoryEntries: boolean,
): Promise<Map<string, ZipArchiveEntry>> {
  const directory = Buffer.alloc(directorySize);
  await handle.read(directory, 0, directorySize, directoryOffset);
  const entries = new Map<string, ZipArchiveEntry>();
  let cursor = 0;
  let seen = 0;
  while (cursor + 46 <= directory.length) {
    if (directory.readUInt32LE(cursor) !== CENTRAL_SIG) {
      break;
    }
    const flags = directory.readUInt16LE(cursor + 8);
    const method = directory.readUInt16LE(cursor + 10);
    const dosTime = directory.readUInt16LE(cursor + 12);
    const dosDate = directory.readUInt16LE(cursor + 14);
    const crc = directory.readUInt32LE(cursor + 16);
    const compressedSize = directory.readUInt32LE(cursor + 20);
    const uncompressedSize = directory.readUInt32LE(cursor + 24);
    const nameLength = directory.readUInt16LE(cursor + 28);
    const extraLength = directory.readUInt16LE(cursor + 30);
    const commentLength = directory.readUInt16LE(cursor + 32);
    const localHeaderOffset = directory.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    if (nameStart + nameLength > directory.length) {
      throw new Error('zip central directory truncated at an entry name');
    }
    // The writer always sets the UTF-8 flag (bit 11); an archive without it
    // is either foreign or corrupted — restore refuses to guess an encoding.
    if ((flags & 0x0800) === 0) {
      throw new Error(
        `zip entry "${directory.toString('latin1', nameStart, nameStart + nameLength)}" is not UTF-8 named`,
      );
    }
    const name = directory.toString('utf8', nameStart, nameStart + nameLength);
    const extra = directory.subarray(nameStart + nameLength, nameStart + nameLength + extraLength);
    const entry: ZipArchiveEntry = {
      name,
      method,
      crc32: crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      mtimeMs: dosToEpochMs(dosDate, dosTime),
    };
    applyZip64Extra(
      extra,
      entry,
      compressedSize === UINT32_MAX,
      uncompressedSize === UINT32_MAX,
      localHeaderOffset === UINT32_MAX,
    );
    if (entries.has(name)) {
      throw new Error(`zip archive lists "${name}" twice`);
    }
    if (isUnsafeEntryName(name)) {
      throw new Error(`zip entry "${name}" has an unsafe path`);
    }
    if (isDirectoryEntry(entry) && !allowDirectoryEntries) {
      throw new Error(`zip entry "${name}" is a directory entry`);
    }
    if (entry.method !== METHOD_STORE && entry.method !== METHOD_DEFLATE) {
      throw new Error(`zip entry "${name}" uses unsupported compression method ${entry.method}`);
    }
    entries.set(name, entry);
    cursor = nameStart + nameLength + extraLength + commentLength;
    seen += 1;
  }
  if (seen !== entryCount) {
    throw new Error(
      `zip central directory holds ${seen} entries, end record promises ${entryCount}`,
    );
  }
  return entries;
}

/** Opens the archive and reads its directory. Throws on anything that is not
 * a readable single-zip-archive (spec 11 section 7 point 2).
 * `allowDirectoryEntries` keeps `name/` entries in the map (card V5: a vault
 * import reads them as folder structure); restore leaves it off. */
export async function openZipArchive(
  filePath: string,
  options: { allowDirectoryEntries?: boolean } = {},
): Promise<ZipArchive> {
  const handle = await open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    if (size < EOCD_MIN_SIZE) {
      throw new Error('not a zip archive: file too small');
    }
    const { entryCount, directorySize, directoryOffset } = await readEocd(handle, size);
    if (directoryOffset + directorySize > size) {
      throw new Error('zip central directory points past the end of the file');
    }
    const entries = await readCentralDirectory(
      handle,
      directoryOffset,
      directorySize,
      entryCount,
      options.allowDirectoryEntries === true,
    );
    return { filePath, entries };
  } finally {
    await handle.close();
  }
}

/** Result of streaming one entry through `scanZipEntry`. */
export interface ZipEntryScan {
  sha256: string;
  crc32: number;
  bytes: number;
}

export interface ZipEntryStream {
  /** Decoded bytes of the entry as a readable stream. */
  stream: Readable;
  /** Resolves with the digest after the stream was consumed completely;
   * rejects with the same error the stream surfaces (size guard, CRC). */
  finished: Promise<ZipEntryScan>;
}

/**
 * Streams one entry's decoded bytes as a `Readable` for piping into other
 * sinks (the storage adapter). The zip-bomb guard and CRC verification are
 * identical to {@link scanZipEntry}; the returned `finished` promise reports
 * them once the consumer drained the stream.
 */
export async function entryStream(
  archive: ZipArchive,
  name: string,
  options: { maxUncompressed: number },
): Promise<ZipEntryStream> {
  const entry = archive.entries.get(name);
  if (entry === undefined) {
    throw new Error(`zip archive does not contain "${name}"`);
  }
  const handle = await open(archive.filePath, 'r');
  // Skip the local file header: its name/extra lengths are its own.
  const marker = Buffer.alloc(30);
  let dataStart: number;
  try {
    await handle.read(marker, 0, 30, entry.localHeaderOffset);
    if (marker.readUInt32LE(0) !== 0x04034b50) {
      throw new Error(`zip entry "${name}" has no local file header`);
    }
    dataStart = entry.localHeaderOffset + 30 + marker.readUInt16LE(26) + marker.readUInt16LE(28);
  } catch (error) {
    await handle.close();
    throw error;
  }
  const hash = createHash('sha256');
  const through = new PassThrough();
  const finished = (async (): Promise<ZipEntryScan> => {
    let crc = 0;
    let bytes = 0;
    const raw = createReadStream(archive.filePath, {
      fd: handle,
      start: dataStart,
      end: dataStart + entry.compressedSize - 1,
      autoClose: false,
    });
    const decoded: AsyncIterable<Buffer> =
      entry.method === METHOD_DEFLATE ? raw.pipe(createInflateRaw()) : raw;
    try {
      for await (const chunk of decoded) {
        bytes += chunk.length;
        if (bytes > options.maxUncompressed) {
          throw new ZipEntryCapError(`zip entry "${name}" unpacks past its declared size limit`);
        }
        hash.update(chunk);
        crc = crc32(chunk, crc);
        if (!through.write(chunk as Buffer)) {
          await once(through, 'drain');
        }
      }
      if (bytes !== entry.uncompressedSize) {
        throw new Error(
          `zip entry "${name}" unpacks to ${bytes} bytes, central directory promises ${entry.uncompressedSize}`,
        );
      }
      if (crc >>> 0 !== entry.crc32) {
        throw new Error(`zip entry "${name}" fails its CRC-32 check`);
      }
      through.end();
      return { sha256: hash.digest('hex'), crc32: crc >>> 0, bytes };
    } catch (error) {
      through.destroy(error as Error);
      throw error;
    } finally {
      raw.destroy();
      await handle.close();
    }
  })();
  // Never leave an unhandled rejection for consumers that only read the
  // stream; `finished` re-reports the failure to whoever awaits it.
  finished.catch(() => undefined);
  return { stream: through, finished };
}

/**
 * Streams one entry's decoded bytes, hashing while reading (spec 11
 * section 8) and feeding every chunk to `onChunk`. The zip-bomb guard is
 * strict: reading more than `maxUncompressed` decoded bytes aborts the
 * stream with an error, so a lying central directory cannot exhaust memory
 * or disk. CRC-32 is verified against the central directory.
 */
export async function scanZipEntry(
  archive: ZipArchive,
  name: string,
  options: {
    maxUncompressed: number;
    onChunk?: (chunk: Buffer) => void | Promise<void>;
  },
): Promise<ZipEntryScan> {
  const { stream, finished } = await entryStream(archive, name, {
    maxUncompressed: options.maxUncompressed,
  });
  try {
    for await (const chunk of stream) {
      await options.onChunk?.(chunk as Buffer);
    }
  } catch {
    // The digest promise carries the real failure message.
  }
  return finished;
}
