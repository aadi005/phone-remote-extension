// Pure session-record logic for the service worker (PLAN 2.4, 2.5). No chrome.* here, so node:test can use it.
// The record lives in chrome.storage.session under the key "session".
import { newSession, buildPhoneUrl } from '../shared/pairing.js';
import { publicDevices } from '../shared/devices.js';

// Phases the offscreen document may report. 'idle' means "no record".
export const PHASES = Object.freeze([
  'waiting', 'negotiating', 'connecting', 'authenticating', 'connected', 'p2p_failed', 'dormant',
]);
// Phases in which the offscreen document should exist.
export const ACTIVE_PHASES = Object.freeze(PHASES.filter((p) => p !== 'dormant'));

export const isActive = (phase) => ACTIVE_PHASES.includes(phase);

export function createRecord(now = Date.now()) {
  const { room, k } = newSession();
  return { room, k, createdAt: now, phase: 'waiting', detail: null, diag: null, updatedAt: now };
}

// Session on a remembered device's home room (T17): room = device.id = homeRoom(k), k = the remembered secret.
// deviceId marks it; toStatus then withholds the QR/url (it would leak the long-lived k).
export function createHomeRecord(device, now = Date.now()) {
  return { room: device.id, k: device.k, deviceId: device.id, createdAt: now, phase: 'waiting', detail: null, diag: null, updatedAt: now };
}

// Fresh room/k, same createdAt semantics reset (a new QR is a new session).
export const regenerate = createRecord;

// Applies a phase report from the offscreen document. Returns the new record, or null when the report must be ignored
// (no record, the session is dormant and the report is a stale one, or `room` is given and is not this session's room).
export function applyPhase(rec, phase, detail = null, now = Date.now(), room = undefined) {
  if (!rec || !PHASES.includes(phase)) return null;
  if (room !== undefined && rec.room !== room) return null; // a report from a previous session's offscreen state
  if (rec.phase === 'dormant' && phase !== 'dormant') return null;
  const next = { ...rec, phase, detail: typeof detail === 'string' ? detail.slice(0, 100) : null, updatedAt: now };
  if (phase === 'waiting' || phase === 'negotiating') next.diag = null; // stale diagnostics from a previous attempt
  return next;
}

export function applyDiag(rec, diag, now = Date.now(), room = undefined) {
  if (!rec || !diag || typeof diag !== 'object') return null;
  if (room !== undefined && rec.room !== room) return null;
  return { ...rec, diag, updatedAt: now };
}

export function resume(rec, now = Date.now()) {
  if (!rec || rec.phase !== 'dormant') return null;
  return { ...rec, phase: 'waiting', detail: null, diag: null, updatedAt: now };
}

// What the popup sees. Includes the phone URL because the popup renders the QR (T7).
// devices: the full stored list; only the public fields (never k) reach the popup.
export function toStatus(rec, cfg, devices = []) {
  const pub = publicDevices(devices);
  if (!rec) return { phase: 'idle', devices: pub, env: cfg?.env, signalUrl: cfg?.signalUrl, phoneOrigin: cfg?.phoneOrigin };
  const home = typeof rec.deviceId === 'string';
  return {
    devices: pub,
    home,
    deviceId: home ? rec.deviceId : null,
    deviceLabel: home ? (pub.find((d) => d.id === rec.deviceId)?.label ?? null) : null,
    phase: rec.phase,
    detail: rec.detail,
    diag: rec.diag,
    room: rec.room,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    url: home ? null : buildPhoneUrl(cfg.phoneOrigin, rec.room, rec.k),
    env: cfg.env,
    signalUrl: cfg.signalUrl,
    phoneOrigin: cfg.phoneOrigin,
  };
}

// What the SW sends to the offscreen doc on hello/start.
export const initMessage = (rec, cfg) => ({
  kind: 'init',
  room: rec.room,
  k: rec.k,
  config: {
    signalUrl: cfg.signalUrl,
    iceServers: cfg.iceServers,
    timings: cfg.timings,
  },
});
