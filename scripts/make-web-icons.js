// Renders the PWA icons in phone/icons/ from scripts/icon-design.js (no dependencies, no network).
// icon-192.png / icon-512.png ("any": rounded tile), icon-maskable-512.png (full bleed, glyph inside the 80% safe zone).
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { iconPixel, rasterise, encodePng } from './icon-design.js';

const render = (size, opts) => encodePng(size, size, rasterise(size, size, (u, v) => iconPixel(u * 128, v * 128, opts), 3));

const out = fileURLToPath(new URL('../phone/icons/', import.meta.url));
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(out, { recursive: true });
  writeFileSync(out + 'icon-192.png', render(192, { tile: 'rounded' }));
  writeFileSync(out + 'icon-512.png', render(512, { tile: 'rounded' }));
  writeFileSync(out + 'icon-maskable-512.png', render(512, { tile: 'full', scale: 0.78 }));
  console.log('wrote phone/icons/icon-192.png, icon-512.png, icon-maskable-512.png');
}
