import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openZipArchive } from '../../src/server/backup/zip-reader.js';
import { packFolderZip } from '../../src/web/pages/vaultZip.js';

/**
 * The archive the browser builds from a folder pick (card V6 point 6) has to be
 * readable by the archive reader of card V5, which refuses every entry without the
 * UTF-8 name flag. `fflate` omits that flag for ASCII names, so `packFolderZip` sets
 * it afterwards — this test is the contract between the two cards: pack, hand the
 * bytes to the real reader, expect the entries back with their content intact.
 */

const SAMPLE: Record<string, Uint8Array> = {
  'README.md': bytes('# Sample\n'),
  'notes/meeting-notes.md': bytes('# Meeting\n'),
  'überischt.md': bytes('# Umlaut name\n'),
};

function bytes(text: string): Uint8Array {
  return new Uint8Array(new TextEncoder().encode(text));
}

describe('packFolderZip (card V6)', () => {
  let dir = '';
  let packed: Uint8Array;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'moniki-v6-zip-'));
    packed = packFolderZip(SAMPLE);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('keeps every entry and its bytes', () => {
    const entries = unzipSync(packed);
    expect(Object.keys(entries).sort()).toEqual(Object.keys(SAMPLE).sort());
    for (const [name, content] of Object.entries(SAMPLE)) {
      expect(new TextDecoder().decode(entries[name])).toBe(new TextDecoder().decode(content));
    }
  });

  it('produces an archive the V5 reader accepts', async () => {
    const path = join(dir, 'folder.zip');
    await writeFile(path, packed);
    const archive = await openZipArchive(path);
    expect([...archive.entries.keys()].sort()).toEqual(Object.keys(SAMPLE).sort());
    expect([...archive.entries.values()].every((entry) => entry.uncompressedSize > 0)).toBe(true);
  });
});
