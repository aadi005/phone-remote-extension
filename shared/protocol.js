// DataChannel protocol (PLAN.md section 5). No imports.

export const PROTOCOL_VERSION = 1;
export const MAX_MSG_BYTES = 4096;
export const MAX_TEXT_CHARS = 1000;
export const MAX_RATE_PER_SEC = 120;
export const PING_INTERVAL_MS = 10000;
export const AUTH_TIMEOUT_MS = 5000;

export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 5;
export const RATE_STEPS = Object.freeze([0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3]);
export const ERRORS = Object.freeze([
  'restricted_page', 'needs_permission', 'no_media', 'no_focused_field',
  'autoplay_blocked', 'unsupported', 'main_unavailable', 'rate_limited', 'not_skippable_yet',
  'needs_trusted', 'unknown_action',
]);
export const MSG_TYPES = Object.freeze(['auth', 'proof', 'auth-ok', 'cmd', 'ack', 'state', 'ping', 'pong', 'bye', 'remember', 'remembered', 'voice', 'voice-delta', 'voice-result', 'agent', 'agent-stop', 'agent-confirm', 'agent-step', 'agent-result']);
export const MAX_VOICE_CHARS = 500;
export const VOICE_ERRORS = Object.freeze(['bad_text', 'busy', 'rate_limited', 'no_key', 'provider_error', 'invalid_output', 'timeout']);
// Point agent (docs/AGENT.md 3.1). AGENT_TOOLS must list the names in extension/agent/tools.js (this file has no imports).
export const AGENT_TOOLS = Object.freeze(['list_clickables', 'find_clickable', 'list_results', 'move_selector', 'click_selected', 'type_text', 'navigate']);
export const AGENT_STEP_KINDS = Object.freeze(['model', 'call', 'result', 'confirm', 'final', 'error']);
export const AGENT_ERRORS = Object.freeze([...VOICE_ERRORS, 'stopped', 'max_steps', 'needs_permission', 'restricted_page']);
export const MAX_AGENT_STEPS = 160;
export const MAX_AGENT_TEXT = 300; // step text and reply
export const SPECIAL_KEYS = Object.freeze([
  'Enter', 'Backspace', 'Delete', 'Tab', 'ShiftTab',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Escape',
]);
export const SCROLL_PAGE_TARGETS = Object.freeze(['up', 'down', 'top', 'bottom']);

const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
const MAC_RE = /^[A-Za-z0-9_-]{43}$/;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const inRange = (v, lo, hi) => num(v) && v >= lo && v <= hi;
const clamp = (v, lim) => Math.max(-lim, Math.min(lim, v));
const utf8Len = (s) => new TextEncoder().encode(s).length;

// Each validator returns normalized args (extras stripped) or null when invalid.
const none = () => ({});
const seconds = (lo, hi) => (a) => (inRange(a.seconds, lo, hi) ? { seconds: a.seconds } : null);

export const ACTIONS = Object.freeze({
  'media.toggle': none,
  'media.play': none,
  'media.pause': none,
  'media.seekBy': seconds(-3600, 3600),
  'media.seekTo': seconds(0, 360000),
  'media.volumeSet': (a) => (inRange(a.value, 0, 1) ? { value: a.value } : null),
  'media.volumeBy': (a) => (inRange(a.delta, -1, 1) ? { delta: a.delta } : null),
  'media.muteToggle': none,
  'media.rateBy': (a) => (a.dir === 1 || a.dir === -1 ? { dir: a.dir } : null),
  'media.rateSet': (a) => (inRange(a.rate, 0.0625, 16) ? { rate: a.rate } : null),
  'media.skipAd': none,
  'media.next': none,
  'media.prev': none,
  'media.fullscreen': none,
  // scroll values are clamped, not rejected (plan: "clamped +-2000"). g (gesture id) is optional.
  'scroll.by': (a) => (num(a.dx) && num(a.dy) && gestureOk(a.g) ? withG({ dx: clamp(a.dx, 2000), dy: clamp(a.dy, 2000) }, a.g) : null),
  'scroll.fling': (a) => (num(a.vx) && num(a.vy) && gestureOk(a.g) ? withG({ vx: clamp(a.vx, 20000), vy: clamp(a.vy, 20000) }, a.g) : null),
  'scroll.stop': none,
  'scroll.page': (a) => (SCROLL_PAGE_TARGETS.includes(a.to) ? { to: a.to } : null),
  'key.text': (a) => (typeof a.text === 'string' && a.text.length >= 1 && a.text.length <= MAX_TEXT_CHARS ? { text: a.text } : null),
  'key.special': (a) => {
    if (!SPECIAL_KEYS.includes(a.key)) return null;
    if (a.count === undefined) return { key: a.key, count: 1 };
    return Number.isInteger(a.count) && a.count >= 1 && a.count <= 50 ? { key: a.key, count: a.count } : null;
  },
  // Tabs of the laptop's current window and page zoom (T18). No tab.close on purpose (not in the plan).
  'tab.list': none,
  'tab.activate': (a) => (Number.isSafeInteger(a.id) && a.id >= 0 ? { id: a.id } : null),
  'tab.next': none,
  'tab.prev': none,
  // Browser back / forward / reload on the active tab (SW only).
  'nav.back': none,
  'nav.forward': none,
  'nav.reload': none,
  'zoom.in': none,
  'zoom.out': none,
  'zoom.reset': none,
  'zoom.set': (a) => (inRange(a.factor, ZOOM_MIN, ZOOM_MAX) ? { factor: a.factor } : null),
  // Point D-pad (docs/AGENT.md 3.1). The agent-only point.* content actions stay out on purpose.
  'point.show': none,
  'point.move': (a) => (['up', 'down', 'left', 'right'].includes(a.dir) ? { dir: a.dir } : null),
  'point.click': none,
  'point.clear': none,
});

function gestureOk(g) {
  return g === undefined || (Number.isSafeInteger(g) && g >= 0);
}
function withG(o, g) {
  if (g !== undefined) o.g = g;
  return o;
}

// Envelope -> JSON string. Throws RangeError if over MAX_MSG_BYTES, TypeError on bad type.
export function encode(type, payload = {}, id) {
  if (!MSG_TYPES.includes(type)) throw new TypeError(`unknown type: ${type}`);
  const msg = { v: PROTOCOL_VERSION, type };
  if (id !== undefined) msg.id = String(id);
  msg.payload = payload;
  const s = JSON.stringify(msg);
  if (utf8Len(s) > MAX_MSG_BYTES) throw new RangeError('message too large');
  return s;
}

const fail = (error) => ({ ok: false, error });

// Parses and validates an incoming raw message (string).
// -> {ok:true, msg:{v,type,id?,payload}} | {ok:false, error:'too_large'|'bad_json'|'bad_envelope'|'unknown_type'|'bad_payload'|'unknown_action'|'bad_args'}
// For type 'cmd', msg.payload is normalized to {action,args}.
export function decode(raw) {
  if (typeof raw !== 'string') return fail('bad_json');
  if (raw.length > MAX_MSG_BYTES || utf8Len(raw) > MAX_MSG_BYTES) return fail('too_large');
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return fail('bad_json');
  }
  if (!isPlain(m) || m.v !== PROTOCOL_VERSION || typeof m.type !== 'string') return fail('bad_envelope');
  if (m.id !== undefined && (typeof m.id !== 'string' || m.id.length === 0 || m.id.length > 64)) return fail('bad_envelope');
  if (!MSG_TYPES.includes(m.type)) return fail('unknown_type');
  const p = m.payload === undefined ? {} : m.payload;
  if (!isPlain(p)) return fail('bad_payload');
  const out = { v: m.v, type: m.type, payload: p };
  if (m.id !== undefined) out.id = m.id;
  switch (m.type) {
    case 'auth':
      if (typeof p.nonce !== 'string' || !NONCE_RE.test(p.nonce)) return fail('bad_payload');
      out.payload = { nonce: p.nonce };
      break;
    case 'proof':
      if (typeof p.mac !== 'string' || !MAC_RE.test(p.mac)) return fail('bad_payload');
      out.payload = { mac: p.mac };
      break;
    case 'cmd': {
      if (out.id === undefined) return fail('bad_envelope');
      const v = validateCmd(out);
      if (!v.ok) return fail(v.error);
      out.payload = { action: v.action, args: v.args };
      break;
    }
    case 'ack':
      if (out.id === undefined || typeof p.ok !== 'boolean') return fail('bad_payload');
      if (p.error !== undefined && !ERRORS.includes(p.error)) return fail('bad_payload');
      if (p.info !== undefined && typeof p.info !== 'string' && !isPlain(p.info)) return fail('bad_payload');
      break;
    // Voice (docs/VOICE.md): phone text -> laptop; laptop streams the reply and reports what ran. Limits keep each under 4096 bytes.
    case 'voice': {
      if (out.id === undefined || typeof p.text !== 'string') return fail('bad_payload');
      const text = p.text.trim();
      if (text.length < 1 || text.length > MAX_VOICE_CHARS) return fail('bad_payload');
      out.payload = { text };
      break;
    }
    case 'voice-delta':
      if (out.id === undefined || typeof p.text !== 'string' || p.text.length > 400 || (p.attempt !== 1 && p.attempt !== 2)) return fail('bad_payload');
      out.payload = { text: p.text, attempt: p.attempt };
      break;
    case 'voice-result': {
      if (out.id === undefined || typeof p.ok !== 'boolean') return fail('bad_payload');
      if (p.reply !== undefined && (typeof p.reply !== 'string' || p.reply.length > 200)) return fail('bad_payload');
      if (p.error !== undefined && !VOICE_ERRORS.includes(p.error)) return fail('bad_payload');
      let ran;
      if (p.ran !== undefined) {
        if (!Array.isArray(p.ran) || p.ran.length > 5) return fail('bad_payload');
        ran = [];
        for (const r of p.ran) {
          if (!isPlain(r) || typeof r.action !== 'string' || !Object.hasOwn(ACTIONS, r.action) || typeof r.ok !== 'boolean') return fail('bad_payload');
          if (r.error !== undefined && !ERRORS.includes(r.error)) return fail('bad_payload');
          if (r.info !== undefined && r.info !== 'no_history') return fail('bad_payload');
          ran.push({ action: r.action, ok: r.ok, ...(r.error !== undefined && { error: r.error }), ...(r.info !== undefined && { info: r.info }) });
        }
      }
      out.payload = { ok: p.ok };
      if (p.reply !== undefined) out.payload.reply = p.reply;
      if (p.error !== undefined) out.payload.error = p.error;
      if (ran !== undefined) out.payload.ran = ran;
      break;
    }
    // Point agent (docs/AGENT.md 3.1): every message carries the run id.
    case 'agent': {
      if (out.id === undefined || typeof p.text !== 'string') return fail('bad_payload');
      const text = p.text.trim();
      if (text.length < 1 || text.length > MAX_VOICE_CHARS) return fail('bad_payload');
      out.payload = { text };
      break;
    }
    case 'agent-stop':
      if (out.id === undefined) return fail('bad_payload');
      out.payload = {};
      break;
    case 'agent-confirm':
      if (out.id === undefined || !Number.isInteger(p.n) || p.n < 1 || p.n > MAX_AGENT_STEPS || typeof p.ok !== 'boolean') return fail('bad_payload');
      out.payload = { n: p.n, ok: p.ok };
      break;
    case 'agent-step':
      if (out.id === undefined || !Number.isInteger(p.n) || p.n < 1 || p.n > MAX_AGENT_STEPS || !AGENT_STEP_KINDS.includes(p.kind)
        || typeof p.text !== 'string' || p.text.length > MAX_AGENT_TEXT
        || (p.tool !== undefined && !AGENT_TOOLS.includes(p.tool)) || (p.ok !== undefined && typeof p.ok !== 'boolean')) return fail('bad_payload');
      out.payload = { n: p.n, kind: p.kind, text: p.text, ...(p.tool !== undefined && { tool: p.tool }), ...(p.ok !== undefined && { ok: p.ok }) };
      break;
    case 'agent-result':
      if (out.id === undefined || typeof p.ok !== 'boolean' || !Number.isInteger(p.steps) || p.steps < 0 || p.steps > MAX_AGENT_STEPS
        || (p.reply !== undefined && (typeof p.reply !== 'string' || p.reply.length > MAX_AGENT_TEXT))
        || (p.error !== undefined && !AGENT_ERRORS.includes(p.error))) return fail('bad_payload');
      out.payload = { ok: p.ok, steps: p.steps, ...(p.reply !== undefined && { reply: p.reply }), ...(p.error !== undefined && { error: p.error }) };
      break;
    // T17: phone asks the laptop to remember this pairing; the laptop confirms once it stored it. Labels are display names.
    case 'remember':
    case 'remembered':
      if (p.label !== undefined && (typeof p.label !== 'string' || p.label.length > 100)) return fail('bad_payload');
      out.payload = p.label === undefined ? {} : { label: p.label };
      break;
    case 'bye':
      if (p.reason !== undefined && (typeof p.reason !== 'string' || p.reason.length > 100)) return fail('bad_payload');
      break;
    default: // auth-ok, state, ping, pong: free-form object, bounded by MAX_MSG_BYTES
      break;
  }
  return { ok: true, msg: out };
}

// msg: a decoded envelope {type:'cmd', payload:{action,args}} (or anything shaped like it).
// -> {ok:true, action, args(normalized)} | {ok:false, error:'bad_payload'|'unknown_action'|'bad_args'}
export function validateCmd(msg) {
  if (!isPlain(msg) || msg.type !== 'cmd' || !isPlain(msg.payload)) return fail('bad_payload');
  const { action } = msg.payload;
  if (typeof action !== 'string' || !Object.hasOwn(ACTIONS, action)) return fail('unknown_action');
  const args = msg.payload.args === undefined ? {} : msg.payload.args;
  if (!isPlain(args)) return fail('bad_args');
  const norm = ACTIONS[action](args);
  return norm ? { ok: true, action, args: norm } : fail('bad_args');
}

// Next playback-rate step. dir=1 -> next higher step, dir=-1 -> next lower; stays at the ends.
// Works from off-step rates too (e.g. 1.1 + 1 -> 1.25).
export function nextRate(cur, dir) {
  const c = num(cur) ? cur : 1;
  const eps = 1e-9;
  if (dir === 1) return RATE_STEPS.find((r) => r > c + eps) ?? RATE_STEPS[RATE_STEPS.length - 1];
  if (dir === -1) return [...RATE_STEPS].reverse().find((r) => r < c - eps) ?? RATE_STEPS[0];
  return c;
}

// Truncates long strings in a state payload so the encoded message stays under MAX_MSG_BYTES.
export function clampState(state, maxStr = 200) {
  const out = {};
  for (const [k, v] of Object.entries(state ?? {})) {
    out[k] = typeof v === 'string' && v.length > maxStr ? v.slice(0, maxStr) : v;
  }
  return out;
}

// Fixed-window limiter (default 120 msgs/s). allow() -> boolean. `now` injectable for tests.
export function createRateLimiter(limit = MAX_RATE_PER_SEC, windowMs = 1000, now = () => Date.now()) {
  let start = now();
  let count = 0;
  return {
    allow() {
      const t = now();
      if (t - start >= windowMs) {
        start = t;
        count = 0;
      }
      return ++count <= limit;
    },
  };
}
