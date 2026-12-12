// Renders the extension icons from scripts/icon-design.js (no dependencies).
// Usage: node scripts/make-icons.js   -> extension/icons/{16,32,48,128}.png
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { iconPixel, rasterise, encodePng } from './icon-design.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = (rel, w, h, colorAt, ss) => fs.writeFileSync(path.join(root, rel), encodePng(w, h, rasterise(w, h, colorAt, ss)));

for (const size of [16, 32, 48, 128]) {
  out(`extension/icons/${size}.png`, size, size, (u, v) => iconPixel(u * 128, v * 128), 8);
}

console.log('icons written');
