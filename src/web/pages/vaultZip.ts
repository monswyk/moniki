import { zipSync } from 'fflate';

/**
 * Packing a browser folder pick into a ZIP for `vaults.import` (card V6 point 6).
 *
 * `fflate` (MIT, already a dependency) writes the general purpose bit flag without
 * bit 11 as long as an entry name is pure ASCII. The archive reader of card V5
 * (`src/server/backup/zip-reader.ts`) refuses any entry without that flag — it will
 * not guess an encoding — so an unpacked folder would never import. The names this
 * helper writes are UTF-8 (they come straight from `File.webkitRelativePath`), so
 * after packing, bit 11 is set on every entry: in the central directory (where the
 * reader looks) and in the local headers (so other readers agree). Neither region is
 * covered by an entry CRC, which only spans the file content, so patching the two
 * flag fields keeps the archive valid.
 */

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL = 0x06054b50;
const UTF8_NAME_FLAG = 0x0800;

/** Bytes of a ZIP whose every entry carries the UTF-8 name flag. */
export function packFolderZip(entries: Record<string, Uint8Array>): Uint8Array<ArrayBuffer> {
  // copy through a fresh ArrayBuffer: fflate's view is ArrayBufferLike and a File
  // wants an ArrayBuffer-backed BlobPart
  const packed = new Uint8Array(zipSync(entries, { level: 6 }));
  markUtf8Names(packed);
  return packed;
}

/** Set bit 11 on all entries of a packed ZIP, in place. */
export function markUtf8Names(packed: Uint8Array): void {
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  const end = findEndOfCentralDirectory(view, packed);
  if (end === null) {
    return;
  }
  const count = view.getUint16(end + 10, true);
  let cursor = view.getUint32(end + 16, true);
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > packed.byteLength || view.getUint32(cursor, true) !== CENTRAL_HEADER) {
      return;
    }
    view.setUint16(cursor + 8, view.getUint16(cursor + 8, true) | UTF8_NAME_FLAG, true);
    const local = view.getUint32(cursor + 42, true);
    if (local + 30 <= packed.byteLength && view.getUint32(local, true) === LOCAL_HEADER) {
      view.setUint16(local + 6, view.getUint16(local + 6, true) | UTF8_NAME_FLAG, true);
    }
    cursor +=
      46 +
      view.getUint16(cursor + 28, true) +
      view.getUint16(cursor + 30, true) +
      view.getUint16(cursor + 32, true);
  }
}

/** Position of the end-of-central-directory record, or null when it is missing. */
function findEndOfCentralDirectory(view: DataView, packed: Uint8Array): number | null {
  const lowest = Math.max(0, packed.byteLength - 22 - 0xffff);
  for (let cursor = packed.byteLength - 22; cursor >= lowest; cursor -= 1) {
    if (view.getUint32(cursor, true) === END_OF_CENTRAL) {
      return cursor;
    }
  }
  return null;
}
