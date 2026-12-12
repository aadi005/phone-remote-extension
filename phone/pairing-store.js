// Fragment handling (PLAN 3.1): the QR fragment is read once, stored in sessionStorage (survives a refresh)
// and then removed from the address bar by the caller. Pure apart from the injected storage.
import { parseFragment, ROOM_RE, K_RE } from './shared/pairing.js';
import { parseDevices, serializeDevices, upsertDevice, removeDevice, touchDevice, findDeviceByK, pickDevice, cleanLabel } from './shared/devices.js';

export const STORE_KEY = 'pr.pairing';

// -> {pairing:{room,k}|null, scrub:boolean, invalid:boolean}
//   scrub: the URL had a fragment that must be removed with history.replaceState.
//   invalid: a fragment was present but malformed (stored pairing is dropped; show "scan a new QR").
export function loadPairing(hash, storage) {
  if (typeof hash === 'string' && hash.replace(/^#/, '') !== '') {
    const p = parseFragment(hash);
    if (!p) {
      clearPairing(storage);
      return { pairing: null, scrub: true, invalid: true };
    }
    try { storage.setItem(STORE_KEY, JSON.stringify(p)); } catch { /* private mode: still works until refresh */ }
    return { pairing: p, scrub: true, invalid: false };
  }
  try {
    const o = JSON.parse(storage.getItem(STORE_KEY) ?? 'null');
    if (o && ROOM_RE.test(o.room) && K_RE.test(o.k)) return { pairing: { room: o.room, k: o.k }, scrub: false, invalid: false };
  } catch { /* corrupt entry */ }
  return { pairing: null, scrub: false, invalid: false };
}

export function clearPairing(storage) {
  try { storage.removeItem(STORE_KEY); } catch { /* ignore */ }
}

// ---- Remembered laptops (T17) ----
// The list lives in localStorage ONLY when the user ticked "Remember this laptop" (it holds k). Which one the user picked
// in this tab is kept in sessionStorage as an id (no secret) so a refresh reconnects to the same laptop.

export const DEVICES_KEY = 'pr.devices';
export const DEVICE_PICK_KEY = 'pr.device';

export function loadDevices(local) {
  try { return parseDevices(local.getItem(DEVICES_KEY)); } catch { return []; }
}
function saveDevices(local, list) {
  try {
    if (list.length) local.setItem(DEVICES_KEY, serializeDevices(list)); else local.removeItem(DEVICES_KEY);
    return true;
  } catch { return false; }
}
export const saveRemembered = (local, dev) => { const l = upsertDevice(loadDevices(local), dev); return saveDevices(local, l) ? l : null; };
export function forgetRemembered(local, session, id) {
  const l = removeDevice(loadDevices(local), id);
  saveDevices(local, l);
  try { if (session.getItem(DEVICE_PICK_KEY) === id) session.removeItem(DEVICE_PICK_KEY); } catch { /* ignore */ }
  return l;
}
export function touchRemembered(local, id, now = Date.now()) { saveDevices(local, touchDevice(loadDevices(local), id, now)); }
export const isRemembered = (local, k) => !!findDeviceByK(loadDevices(local), k);
export function pickRemembered(session, id) { try { session.setItem(DEVICE_PICK_KEY, id); } catch { /* ignore */ } }

// What the page should do on load. Order: a fresh QR fragment, then this tab's QR pairing, then a remembered laptop
// (the one picked in this tab, the only one, or a chooser when there are several).
// -> {kind:'pairing', pairing, scrub} | {kind:'invalid', scrub:true} | {kind:'device', device, scrub:false}
//    | {kind:'choose', devices} | {kind:'none'}
export function bootPlan(hash, session, local) {
  const r = loadPairing(hash, session);
  if (r.invalid) return { kind: 'invalid', scrub: true };
  if (r.pairing) {
    if (r.scrub) { try { session.removeItem(DEVICE_PICK_KEY); } catch { /* ignore */ } }
    return { kind: 'pairing', pairing: r.pairing, scrub: r.scrub };
  }
  const devices = loadDevices(local);
  let picked = null;
  try { picked = session.getItem(DEVICE_PICK_KEY); } catch { /* ignore */ }
  if (picked && devices.some((d) => d.id === picked)) return { kind: 'device', device: pickDevice(devices, picked), scrub: false };
  if (devices.length === 1) return { kind: 'device', device: devices[0], scrub: false };
  if (devices.length > 1) return { kind: 'choose', devices };
  return { kind: 'none' };
}

// Display name of this phone, sent to the laptop with the "remember" request.
export function phoneLabel(ua = '') {
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? 'Android phone' : 'Android tablet';
  return cleanLabel('Phone', 'Phone');
}
