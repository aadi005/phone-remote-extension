// Remembered devices (PLAN 3.5 Phase 3, T17). Pure helpers shared by the extension (chrome.storage.local) and the
// phone (localStorage). A record is {id, label, k, createdAt, lastUsed}; id = homeRoom(k), the stable rendezvous room.
// Shared files do not import each other, so the id derivation (pairing.js homeRoom) is passed in by the caller.
// k only ever lives in these two stores. Anything shown in a UI or sent in a status message goes through publicDevices().
const K_RE = /^[A-Za-z0-9_-]{43}$/;
const ROOM_RE = /^[A-Za-z0-9_-]{22}$/;

export const MAX_DEVICES = 5;
export const MAX_LABEL = 40;

// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g;

// Strips control characters, collapses whitespace, trims and truncates. Returns `fallback` when nothing is left.
export function cleanLabel(s, fallback = '') {
  if (typeof s !== 'string') return fallback;
  const t = s.replace(BAD_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL);
  return t || fallback;
}

// Shape check only (the id/k relation is checked by verifyDevice, which is async).
function valid(d) {
  return !!d && typeof d === 'object' && ROOM_RE.test(d.id) && K_RE.test(d.k)
    && Number.isFinite(d.createdAt) && Number.isFinite(d.lastUsed) && typeof d.label === 'string';
}

// deriveId = homeRoom from shared/pairing.js
export async function makeDevice(k, label, now, deriveId) {
  return { id: await deriveId(k), label: cleanLabel(label, 'Device'), k, createdAt: now, lastUsed: now };
}

// True when id really is homeRoom(k): protects against a tampered or corrupted store pointing at someone else's room.
export async function verifyDevice(d, deriveId) {
  try { return valid(d) && (await deriveId(d.k)) === d.id; } catch { return false; }
}

// raw: a JSON string, an array, or anything. Invalid entries are dropped, duplicates collapse to one,
// result is sorted most recently used first and capped at MAX_DEVICES.
export function parseDevices(raw) {
  let v = raw;
  if (typeof raw === 'string') { try { v = JSON.parse(raw); } catch { return []; } }
  if (!Array.isArray(v)) return [];
  const seen = new Set();
  const out = [];
  for (const d of v) {
    if (!valid(d) || seen.has(d.id)) continue;
    seen.add(d.id);
    out.push({ id: d.id, label: cleanLabel(d.label, 'Device'), k: d.k, createdAt: d.createdAt, lastUsed: d.lastUsed });
  }
  return out.sort((a, b) => b.lastUsed - a.lastUsed).slice(0, MAX_DEVICES);
}

export const serializeDevices = (list) => JSON.stringify(parseDevices(list));

// Insert or refresh a device (keeps createdAt of an existing entry; the label is updated).
export function upsertDevice(list, dev) {
  const cur = parseDevices(list);
  const old = cur.find((d) => d.id === dev.id);
  const next = { ...dev, createdAt: old?.createdAt ?? dev.createdAt };
  return parseDevices([next, ...cur.filter((d) => d.id !== dev.id)]);
}

export const removeDevice = (list, id) => parseDevices(list).filter((d) => d.id !== id);

export function touchDevice(list, id, now = Date.now()) {
  return parseDevices(parseDevices(list).map((d) => (d.id === id ? { ...d, lastUsed: now } : d)));
}

export const findDevice = (list, id) => parseDevices(list).find((d) => d.id === id) ?? null;
export const findDeviceByK = (list, k) => parseDevices(list).find((d) => d.k === k) ?? null;

// Which device to connect to by default: the preferred id if present, else the most recently used one.
export function pickDevice(list, preferredId) {
  const cur = parseDevices(list);
  return cur.find((d) => d.id === preferredId) ?? cur[0] ?? null;
}

// Safe for the popup / status messages: no k.
export const publicDevices = (list) => parseDevices(list).map(({ id, label, createdAt, lastUsed }) => ({ id, label, createdAt, lastUsed }));
