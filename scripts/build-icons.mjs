// Renders the brand icons from the binding design sources
// (docs/spec/design/README.md §Brand) into public/. Run via `npm run build:icons`
// and commit the result; the server serves public/ under /public/ and Vite
// copies it into the web bundle (vite.config.ts publicDir).
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const assetsDir = join(root, 'docs', 'spec', 'design', 'assets');
const outDir = join(root, 'public');

/** [source svg, output png, target width px] — heights follow from the square viewBox. */
const jobs = [
  ['logo-mark.svg', 'icon-512.png', 512],
  ['logo-mark.svg', 'apple-touch-icon.png', 180],
  ['favicon-32.svg', 'favicon-32.png', 32],
  ['favicon-16.svg', 'favicon-16.png', 16],
];

mkdirSync(outDir, { recursive: true });

for (const [source, target, width] of jobs) {
  const svg = readFileSync(join(assetsDir, source), 'utf8');
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: width } }).render().asPng();
  writeFileSync(join(outDir, target), png);
  console.log(`${target}: ${width}px from ${source} (${png.length} bytes)`);
}

// SVG favicon for modern browsers: the 32 px artwork scales losslessly.
copyFileSync(join(assetsDir, 'favicon-32.svg'), join(outDir, 'favicon.svg'));
console.log('favicon.svg: copied from favicon-32.svg');
