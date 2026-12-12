// Pure room/admission/origin logic (PLAN.md section 4). No Workers APIs: unit-tested under node:test.
import {
  CLOSE, MAX_MSGS_PER_SOCKET, MSG_WINDOW_MS, ROOM_TTL_MS, validateClientMsg,
} from '../../shared/signal.js';

export const otherRole = (role) => (role === 'host' ? 'phone' : 'host');

// present = { host: {token}|null, phone: {token}|null } (sockets already in the room, excluding the joiner).
// -> { kind:'reject', code, error } | { kind:'admit', replace, joinedToSelf, peerJoinedToHost, peerJoinedToSelf }
export function decideJoin(role, token, present) {
  const host = present?.host ?? null;
  const phone = present?.phone ?? null;
  if (role === 'host') {
    if (host && host.token !== token) return { kind: 'reject', code: CLOSE.BAD_TOKEN, error: 'bad_token' };
    // No host yet but a phone is here: a legitimate host has the phone's token (it was checked against the old host's).
    if (!host && phone && phone.token !== token) return { kind: 'reject', code: CLOSE.BAD_TOKEN, error: 'bad_token' };
    // Same token => the old host socket is replaced. If a phone is already waiting, tell the new host to offer.
    return { kind: 'admit', replace: !!host, joinedToSelf: false, peerJoinedToHost: false, peerJoinedToSelf: !!phone };
  }
  if (role === 'phone') {
    if (!host) return { kind: 'reject', code: CLOSE.HOST_ABSENT, error: 'host_absent' };
    if (host.token !== token) return { kind: 'reject', code: CLOSE.BAD_TOKEN, error: 'bad_token' };
    return { kind: 'admit', replace: !!phone, joinedToSelf: true, peerJoinedToHost: true, peerJoinedToSelf: false };
  }
  return { kind: 'reject', code: CLOSE.BAD_REQUEST, error: 'bad_message' };
}

// Counts an incoming frame against the per-socket cap, per time window (a long-lived host socket must not die of a
// lifetime cap while the phone retries). `winStart` = start of the current window (attachment); now = Date.now().
// -> { ok, count, winStart }
export function nextMsgCount(count, now, winStart) {
  const fresh = Number.isFinite(now) && (!Number.isFinite(winStart) || now - winStart >= MSG_WINDOW_MS);
  const n = (fresh || !Number.isInteger(count) ? 0 : count) + 1;
  return { ok: n <= MAX_MSGS_PER_SOCKET, count: n, winStart: fresh ? now : winStart };
}

// Decides what to do with a raw frame from `role`.
// -> { action:'relay', raw, to } | { action:'error', code } | { action:'drop' }
export function planMessage(raw, role, peerPresent) {
  const v = validateClientMsg(raw);
  if (!v.ok) return { action: 'error', code: v.code };
  if (!peerPresent) return role === 'phone' ? { action: 'error', code: 'host_absent' } : { action: 'drop' };
  return { action: 'relay', raw, to: otherRole(role) };
}

export const alarmTime = (now) => now + ROOM_TTL_MS;

const csv = (s) => String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const EXT_ORIGIN_RE = /^chrome-extension:\/\/([a-p]{32})$/;

// env.ALLOWED_ORIGINS: comma-separated exact origins (phone page, dev origins).
// env.ALLOWED_EXTENSION_IDS: comma-separated extension ids, or "*" (any chrome-extension:// origin; dev only).
export function isOriginAllowed(origin, env) {
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return false;
  if (csv(env?.ALLOWED_ORIGINS).includes(origin)) return true;
  const m = EXT_ORIGIN_RE.exec(origin);
  if (!m) return false;
  const ids = csv(env?.ALLOWED_EXTENSION_IDS);
  return ids.includes('*') || ids.includes(m[1]);
}

// In-memory per-key token bucket (fallback when the Workers rate-limit binding is absent).
export function bucketTake(map, key, now, { limit, periodMs, maxKeys = 5000 }) {
  let b = map.get(key);
  if (!b || now - b.start >= periodMs) {
    if (!b && map.size >= maxKeys) {
      for (const [k, v] of map) if (now - v.start >= periodMs) map.delete(k);
      if (map.size >= maxKeys) map.clear();
    }
    b = { start: now, n: 0 };
    map.set(key, b);
  }
  b.n += 1;
  return b.n <= limit;
}
