// The committed brand icons (public/) must exist with the pixel sizes the
// design prescribes (docs/spec/design README §Brand). PNG header bytes:
// width at offset 16, height at 20 (IHDR, big-endian).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const publicDir = new URL('../../public/', import.meta.url);

function pngSize(file: string): { width: number; height: number } {
  const bytes = readFileSync(new URL(file, publicDir));
  expect(bytes.subarray(1, 4).toString('latin1')).toBe('PNG');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe('brand icons (scripts/build-icons.mjs output)', () => {
  it.each([
    ['icon-512.png', 512],
    ['apple-touch-icon.png', 180],
    ['favicon-32.png', 32],
    ['favicon-16.png', 16],
  ] as const)('%s is %i × %i pixels', (file, size) => {
    expect(pngSize(file)).toEqual({ width: size, height: size });
  });

  it('serves the 32 px favicon artwork as the SVG favicon, byte-identical', () => {
    const copied = readFileSync(new URL('favicon.svg', publicDir));
    const source = readFileSync(
      new URL('../../docs/spec/design/assets/favicon-32.svg', import.meta.url),
    );
    expect(copied.equals(source)).toBe(true);
  });
});
