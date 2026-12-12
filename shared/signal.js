// Signaling schema, limits, close codes, regexes (PLAN.md section 4). No imports.

export const ROOM_RE = /^[A-Za-z0-9_-]{22}$/;
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const MAC_RE = /^[A-Za-z0-9_-]{43}$/;
export const ROLES = Object.freeze(['host', 'phone']);

export const MAX_SDP_CHARS = 12000;
export const MAX_FRAME_BYTES = 16 * 1024;
export const MAX_MSGS_PER_SOCKET = 40; // per socket, per MSG_WINDOW_MS (sliding: the count restarts when the window ends)
export const MSG_WINDOW_MS = 60 * 1000;
export const HOST_PING_INTERVAL_MS = 30000;
export const ROOM_TTL_MS = 15 * 60 * 1000;

export const CLOSE = Object.freeze({
  BAD_REQUEST: 4000,
  BAD_TOKEN: 4001,
  HOST_ABSENT: 4004,
  EXPIRED: 4008,
  REPLACED: 4009,
  RATE_LIMITED: 4029,
});

export const P2P_FAIL_REASONS = Object.freeze(['timeout', 'ice_failed']);
export const SERVER_ERROR_CODES = Object.freeze(['host_absent', 'bad_token', 'rate_limited', 'too_large', 'bad_message']);
// Client message types the DO relays unchanged to the other role.
export const RELAYED_TYPES = Object.freeze(['offer', 'answer', 'p2p-failed', 'bye']);

const hasOnly = (o, keys) => Object.keys(o).every((k) => keys.includes(k));
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const bad = (code) => ({ ok: false, code });

function utf8Len(s) {
  return new TextEncoder().encode(s).length;
}

// Validates a raw WebSocket frame from a client. Strings only.
// -> {ok:true, msg} | {ok:false, code:'too_large'|'bad_message'}
export function validateClientMsg(raw) {
  if (typeof raw !== 'string') return bad('bad_message');
  // cheap pre-check (UTF-16 units <= bytes) then exact
  if (raw.length > MAX_FRAME_BYTES || utf8Len(raw) > MAX_FRAME_BYTES) return bad('too_large');
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return bad('bad_message');
  }
  if (!isPlain(m) || typeof m.t !== 'string') return bad('bad_message');
  switch (m.t) {
    case 'offer':
    case 'answer':
      if (!hasOnly(m, ['t', 'sdp', 'mac'])) return bad('bad_message');
      if (typeof m.sdp !== 'string' || m.sdp.length === 0) return bad('bad_message');
      if (m.sdp.length > MAX_SDP_CHARS) return bad('too_large');
      if (typeof m.mac !== 'string' || !MAC_RE.test(m.mac)) return bad('bad_message');
      return { ok: true, msg: m };
    case 'p2p-failed':
      if (!hasOnly(m, ['t', 'reason']) || !P2P_FAIL_REASONS.includes(m.reason)) return bad('bad_message');
      return { ok: true, msg: m };
    case 'bye':
      if (!hasOnly(m, ['t'])) return bad('bad_message');
      return { ok: true, msg: m };
    default:
      return bad('bad_message');
  }
}

// Validates DO -> client messages (for the signaling clients). Takes a raw string.
export function validateServerMsg(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_FRAME_BYTES) return bad('bad_message');
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return bad('bad_message');
  }
  if (!isPlain(m)) return bad('bad_message');
  if (m.t === 'joined' || m.t === 'peer-joined' || m.t === 'peer-left') {
    return hasOnly(m, ['t']) ? { ok: true, msg: m } : bad('bad_message');
  }
  if (m.t === 'error') {
    return hasOnly(m, ['t', 'code']) && SERVER_ERROR_CODES.includes(m.code) ? { ok: true, msg: m } : bad('bad_message');
  }
  if (RELAYED_TYPES.includes(m.t)) return validateClientMsg(raw);
  return bad('bad_message');
}

export const serverMsg = Object.freeze({
  joined: () => JSON.stringify({ t: 'joined' }),
  peerJoined: () => JSON.stringify({ t: 'peer-joined' }),
  peerLeft: () => JSON.stringify({ t: 'peer-left' }),
  error: (code) => JSON.stringify({ t: 'error', code }),
});

export const clientMsg = Object.freeze({
  offer: (sdp, mac) => JSON.stringify({ t: 'offer', sdp, mac }),
  answer: (sdp, mac) => JSON.stringify({ t: 'answer', sdp, mac }),
  p2pFailed: (reason) => JSON.stringify({ t: 'p2p-failed', reason }),
  bye: () => JSON.stringify({ t: 'bye' }),
});

// Validates the /ws query params. -> {ok:true, room, role, token} | {ok:false}
export function validateConnectParams({ room, role, token } = {}) {
  if (!ROOM_RE.test(room ?? '') || !TOKEN_RE.test(token ?? '') || !ROLES.includes(role)) return { ok: false };
  return { ok: true, room, role, token };
}
