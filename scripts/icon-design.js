// The Phone Remote icon, defined once in a 128x128 unit space and shared by:
//   scripts/make-icons.js      -> extension/icons/*.png
//   scripts/make-web-icons.js  -> phone/icons/*.png (PWA)
// assets/icon.svg mirrors these shapes for humans and design tools; keep them in sync.
//
// Design: a smartphone (white body, dark screen, earpiece slot, home bar) showing a play button,
// on an indigo -> violet gradient tile.

const GRAD_A = [0x4f, 0x46, 0xe5]; // indigo-600, top-left
const GRAD_B = [0x93, 0x33, 0xea]; // purple-600, bottom-right
const BODY = [0xff, 0xff, 0xff];
const SCREEN = [0x1e, 0x1b, 0x4b]; // indigo-950
const SLOT = [0xc7, 0xd2, 0xfe]; // indigo-200
const PLAY = [0xff, 0xff, 0xff];

export function gradient(t) {
  const k = Math.min(1, Math.max(0, t));
  return GRAD_A.map((a, i) => Math.round(a + (GRAD_B[i] - a) * k));
}

export function inRoundRect(x, y, rx0, ry0, w, h, r) {
  if (x < rx0 || y < ry0 || x > rx0 + w || y > ry0 + h) return false;
  const cx = Math.min(Math.max(x, rx0 + r), rx0 + w - r);
  const cy = Math.min(Math.max(y, ry0 + r), ry0 + h - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function inTriangle(x, y, [ax, ay], [bx, by], [cx, cy]) {
  const d = (px, py, qx, qy, sx, sy) => (px - sx) * (qy - sy) - (qx - sx) * (py - sy);
  const d1 = d(x, y, ax, ay, bx, by), d2 = d(x, y, bx, by, cx, cy), d3 = d(x, y, cx, cy, ax, ay);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

// The phone glyph only. Returns a colour, or null outside the phone.
export function phonePixel(x, y) {
  if (!inRoundRect(x, y, 38, 12, 52, 104, 13)) return null; // body
  if (inRoundRect(x, y, 57, 15.5, 14, 3.5, 1.75)) return SLOT; // earpiece
  if (inRoundRect(x, y, 57, 108, 14, 3.5, 1.75)) return SLOT; // home bar
  if (inRoundRect(x, y, 43, 23, 42, 81, 6)) { // screen
    if (inTriangle(x, y, [57, 52], [57, 76], [76, 64])) return PLAY;
    return SCREEN;
  }
  return BODY;
}

// Full app icon. tile: 'rounded' (transparent corners), 'full' (full-bleed square, for maskable icons),
// or 'none' (glyph only). scale < 1 shrinks the glyph about the centre (maskable safe zone).
export function iconPixel(x, y, { tile = 'rounded', scale = 1 } = {}) {
  if (tile === 'rounded' && !inRoundRect(x, y, 0, 0, 128, 128, 28)) return null;
  const gx = 64 + (x - 64) / scale, gy = 64 + (y - 64) / scale;
  const g = phonePixel(gx, gy);
  if (g) return g;
  return tile === 'none' ? null : gradient((x + y) / 256);
}

// Supersampled RGBA rasteriser. colorAt(u, v) takes unit coordinates (0..1) and returns [r,g,b] or null.
export function rasterise(w, h, colorAt, ss = 6) {
  const rgba = Buffer.alloc(w * h * 4);
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
        const c = colorAt((px + (sx + 0.5) / ss) / w, (py + (sy + 0.5) / ss) / h);
        if (c) { r += c[0]; g += c[1]; b += c[2]; a++; }
      }
      const o = (py * w + px) * 4;
      if (a) { rgba[o] = Math.round(r / a); rgba[o + 1] = Math.round(g / a); rgba[o + 2] = Math.round(b / a); }
      rgba[o + 3] = Math.round((255 * a) / (ss * ss));
    }
  }
  return rgba;
}

// Minimal PNG encoder (8-bit RGBA, no dependencies).
import zlib from 'node:zlib';
const crcTable = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
export function encodePng(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
