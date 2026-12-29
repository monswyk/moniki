/**
 * Streaming ZIP writer (card BR1, docs/spec/11-backup-restore.md section 8).
 * Entries are written one at a time while their source iterables are consumed,
 * so the archive never sits in memory: local header, deflated data with bit-3
 * data descriptors (CRC and sizes appended after the stream), and one central
 * directory over all entries when the caller's file iterable is exhausted.
 *
 * The caller drives the generator: every yielded Buffer is the next piece of
 * the archive; the generator's return value is the entry list with the
 * sha256 and uncompressed size of each entry (spec 11 section 2.1).
 */
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { crc32, createDeflateRaw } from 'node:zlib';

const LOCAL_HEADER_SIG = 0x04034b50;
const DESCRIPTOR_SIG = 0x08074b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
/** "Need at least version 2.0" — deflate plus data descriptors. */
const VERSION = 20;
/** Bit 3 data descriptor + bit 11 UTF-8 entry names. */
const FLAG = 0x0808;
const METHOD_DEFLATE = 8;
const UINT32_MAX = 0xffffffff;
const MAX_ENTRIES = 0xffff;

/** One archive entry: its name and a raw (uncompressed) byte source. */
export interface ZipFileInput {
  name: string;
  source: AsyncIterable<Buffer>;
  /** Per-entry timestamp in epoch milliseconds (UTC); falls back to the
   * global `mtimeMs` of `streamZip` when absent or not finite (card V5:
   * vault exports stamp each node with its change date). */
  mtimeMs?: number;
}

/** The result recorded for one finished entry. */
export interface ZipEntryInfo {
  name: string;
  /** Lower-case hex sha256 over the raw entry bytes. */
  sha256: string;
  /** Uncompressed entry size in bytes. */
  bytes: number;
  crc32: number;
  compressedBytes: number;
  /** Byte offset of the local header inside the archive. */
  localOffset: number;
}

/** Encodes a timestamp as MS-DOS date/time fields (UTC, ZIP epoch 1980). */
function dosDateTime(ms: number): { time: number; date: number } {
  const d = new Date(ms);
  const year = Math.max(1980, Math.min(2107, d.getUTCFullYear()));
  const time =
    (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (Math.floor(d.getUTCSeconds() / 2) & 0x1f);
  const date = ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  return { time, date };
}

function localHeader(name: Buffer, time: number, date: number): Buffer {
  const buf = Buffer.alloc(30 + name.length);
  buf.writeUInt32LE(LOCAL_HEADER_SIG, 0);
  buf.writeUInt16LE(VERSION, 4);
  buf.writeUInt16LE(FLAG, 6);
  buf.writeUInt16LE(METHOD_DEFLATE, 8);
  buf.writeUInt16LE(time, 10);
  buf.writeUInt16LE(date, 12);
  // CRC and sizes stay zero: the data descriptor after the data carries them.
  buf.writeUInt32LE(0, 14);
  buf.writeUInt32LE(0, 18);
  buf.writeUInt32LE(0, 22);
  buf.writeUInt16LE(name.length, 26);
  buf.writeUInt16LE(0, 28);
  name.copy(buf, 30);
  return buf;
}

function dataDescriptor(crc: number, compressed: number, bytes: number): Buffer {
  const buf = Buffer.alloc(16);
  buf.writeUInt32LE(DESCRIPTOR_SIG, 0);
  buf.writeUInt32LE(crc >>> 0, 4);
  buf.writeUInt32LE(compressed, 8);
  buf.writeUInt32LE(bytes, 12);
  return buf;
}

function centralHeader(entry: ZipEntryInfo, time: number, date: number): Buffer {
  const name = Buffer.from(entry.name, 'utf8');
  const buf = Buffer.alloc(46 + name.length);
  buf.writeUInt32LE(CENTRAL_SIG, 0);
  buf.writeUInt16LE(VERSION, 4);
  buf.writeUInt16LE(VERSION, 6);
  buf.writeUInt16LE(FLAG, 8);
  buf.writeUInt16LE(METHOD_DEFLATE, 10);
  buf.writeUInt16LE(time, 12);
  buf.writeUInt16LE(date, 14);
  buf.writeUInt32LE(entry.crc32 >>> 0, 16);
  buf.writeUInt32LE(entry.compressedBytes, 20);
  buf.writeUInt32LE(entry.bytes, 24);
  buf.writeUInt16LE(name.length, 28);
  buf.writeUInt16LE(0, 30);
  buf.writeUInt16LE(0, 32);
  buf.writeUInt16LE(0, 34);
  buf.writeUInt16LE(0, 36);
  buf.writeUInt32LE(0, 38);
  buf.writeUInt32LE(entry.localOffset, 42);
  name.copy(buf, 46);
  return buf;
}

function endOfCentralDirectory(entries: number, size: number, offset: number): Buffer {
  const buf = Buffer.alloc(22);
  buf.writeUInt32LE(EOCD_SIG, 0);
  buf.writeUInt16LE(0, 4);
  buf.writeUInt16LE(0, 6);
  buf.writeUInt16LE(entries, 8);
  buf.writeUInt16LE(entries, 10);
  buf.writeUInt32LE(size, 12);
  buf.writeUInt32LE(offset, 16);
  buf.writeUInt16LE(0, 20);
  return buf;
}

/**
 * Writes one entry. Yields the local header, the deflated data and the data
 * descriptor; the sha256, CRC-32 and byte counts accumulate over the raw
 * chunks in the pump. An error from `source` destroys the deflate stream and
 * surfaces at the yield site.
 */
async function* writeEntry(
  file: ZipFileInput,
  time: number,
  date: number,
  localOffset: number,
): AsyncGenerator<Buffer, ZipEntryInfo> {
  const name = Buffer.from(file.name, 'utf8');
  yield localHeader(name, time, date);
  const hash = createHash('sha256');
  let crc = 0;
  let bytes = 0;
  let compressed = 0;
  const deflate = createDeflateRaw({ level: 6 });
  deflate.on('error', () => undefined); // the for-await re-throws the stream error
  const abort = new AbortController();
  const pump = (async () => {
    try {
      for await (const chunk of file.source) {
        hash.update(chunk);
        crc = crc32(chunk, crc);
        bytes += chunk.length;
        if (!deflate.write(chunk)) {
          await once(deflate, 'drain', { signal: abort.signal }).catch(() => undefined);
        }
      }
      deflate.end();
    } catch (err) {
      if (!deflate.destroyed) {
        deflate.destroy(err as Error);
      }
    }
  })();
  try {
    for await (const out of deflate) {
      compressed += out.length;
      yield out;
    }
  } finally {
    abort.abort();
    if (!deflate.destroyed) {
      deflate.destroy();
    }
    await pump.catch(() => undefined);
  }
  if (bytes > UINT32_MAX || compressed > UINT32_MAX) {
    throw new Error(
      `ZIP entry "${file.name}" exceeds the 4 GiB ZIP32 limit (${bytes} raw / ${compressed} deflated bytes)`,
    );
  }
  yield dataDescriptor(crc, compressed, bytes);
  return {
    name: file.name,
    sha256: hash.digest('hex'),
    bytes,
    crc32: crc,
    compressedBytes: compressed,
    localOffset,
  };
}

/**
 * Streams a complete ZIP archive over `files`. Every yielded Buffer is the next
 * archive chunk; the caller may append further files while iterating (the
 * manifest is added last once the earlier entries' digests are known). The
 * generator returns the finished entry list in the order they were written.
 * `mtimeMs` timestamps all entries (UTC) so the archive bytes are a pure
 * function of content plus timestamp.
 */
export async function* streamZip(
  files: AsyncIterable<ZipFileInput>,
  mtimeMs: number,
  onEntry?: (entry: ZipEntryInfo) => void,
): AsyncGenerator<Buffer, ZipEntryInfo[]> {
  const entries: ZipEntryInfo[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for await (const file of files) {
    const stampMs =
      typeof file.mtimeMs === 'number' && Number.isFinite(file.mtimeMs) ? file.mtimeMs : mtimeMs;
    const { time, date } = dosDateTime(stampMs);
    const localOffset = offset;
    const gen = writeEntry(file, time, date, localOffset);
    let step = await gen.next();
    while (!step.done) {
      offset += step.value.length;
      yield step.value;
      step = await gen.next();
    }
    entries.push(step.value);
    central.push(centralHeader(step.value, time, date));
    onEntry?.(step.value);
  }
  if (entries.length > MAX_ENTRIES) {
    throw new Error(
      `ZIP archive would hold ${entries.length} entries; ZIP32 allows ${MAX_ENTRIES}`,
    );
  }
  const centralOffset = offset;
  let centralSize = 0;
  for (const record of central) {
    offset += record.length;
    centralSize += record.length;
    yield record;
  }
  yield endOfCentralDirectory(entries.length, centralSize, centralOffset);
  return entries;
}
