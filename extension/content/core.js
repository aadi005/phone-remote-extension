// Content-script core (PLAN 6.2). Classic script, no imports. Loaded first in every frame (all_frames), then
// media-generic.js, scroll.js, keyboard.js (each a classic script that plugs into this file).
//
// ===================== CONTRACT FOR PLUGIN FILES (scroll.js, keyboard.js, adapters) =====================
// Every plugin file starts with:   const PR = globalThis.PR; if (!PR || PR.scroll) return;   (inside an IIFE)
//
//   PR.register(prefix, handler)
//     prefix  : 'scroll' | 'key' | 'media' ... or one full action like 'key.text' (a trailing '.' or '.*' is ignored). The handler receives
//               every action whose name starts with prefix + '.', e.g. register('scroll', h) gets 'scroll.by'.
//               Longest prefix wins; registering the same prefix again replaces the old handler.
//     handler : (action, args, ctx) => PR.SKIP | {ok, error?, info?} | Promise<{ok, error?, info?}>
//               action = full name ('scroll.by'); args = already validated by the SW (shared/protocol.js);
//               ctx = {frameIsTop:boolean}.
//               error must be one of PR.ERRORS ('no_media', 'no_focused_field', 'unsupported', ...); anything else
//               is mapped to 'unsupported' with the original text in info. A throw / rejection becomes
//               {ok:false, error:'unsupported', info:<message>}. Never needed to try/catch for the boundary.
//     PR.SKIP : return this SYNCHRONOUSLY to stay silent. The SW broadcasts 'key.*' to all frames of the tab and the
//               first frame that replies wins, so frames that are not the focused editable must return PR.SKIP.
//               (A promise that resolves to PR.SKIP is treated as 'unsupported'.)
//   Routing by the SW (background/targets.js frameStrategy): media.* -> the frame that last reported media (else
//   frame 0, else probe all frames); key.* -> all frames (first reply wins; none replies -> no_focused_field);
//   everything else (scroll.*) -> frame 0 only.
//
//   PR.registerState(fn)  fn() => object|null, merged (in registration order) into the state pushed to the phone,
//                         e.g. keyboard.js registers () => ({focusEditable: ...}). Must be cheap and never throw
//                         (a throwing provider is ignored).
//   PR.requestPush()      ask for a state push (coalesced, throttled; only sent when the merged state changed).
//   PR.collectState()     the merged state {site, hasMedia, ...providers}.
//   PR.dispatch(action, args) -> Promise<reply|PR.SKIP>   used by the message listener; handy in tests.
//   PR.ERRORS, PR.isTop, PR.debug (set true to console.debug dispatches)
//
// Messages handled (chrome.runtime.onMessage, sender must be this extension):
//   {pr:'cmd', action, args} -> reply {ok, error?, info?} | no reply when the handler returns PR.SKIP
//   {pr:'ping'}              -> {ok:true, top}              (SW uses it to detect an injected content script)
//   {pr:'getState'}          -> {ok:true, state}            (SW pulls state on tab activation)
// Sent to the SW:  {pr:'state', state}  (throttled: >= 250 ms apart, currentTime at most ~1/s, only on change).
// ========================================================================================================
(() => {
  'use strict';
  const g = globalThis;
  if (g.PR && g.PR.__loaded) return; // idempotent: re-injection (scripting.executeScript) is a no-op
  const PR = (g.PR = g.PR || {});
  PR.__loaded = true;
  PR.debug = false;
  // Debug logging (off by default). Turn on, then reload the tab:
  //   page console on the site:  localStorage.setItem('pr.debug','1')      (off: localStorage.removeItem('pr.debug'))
  //   or any extension context:  chrome.storage.local.set({'pr.debug': true})
  // PR.log never prints when off. Callers must pass only selectors, action names and path names, never typed text,
  // URLs with tokens or room codes.
  try { if (g.localStorage && g.localStorage.getItem('pr.debug') === '1') PR.debug = true; } catch { /* storage blocked */ }
  try {
    g.chrome.storage.local.get('pr.debug', (r) => { try { if (r && r['pr.debug']) PR.debug = true; } catch { /* ignore */ } });
  } catch { /* no chrome.storage (tests, other contexts) */ }
  PR.log = (tag, ...rest) => { if (PR.debug) { try { console.debug(`[PR:${tag}]`, ...rest); } catch { /* ignore */ } } };
  PR.SKIP = Object.freeze({ skip: true });
  // Mirrors shared/protocol.js ERRORS (parity checked in test/content-logic.test.js).
  PR.ERRORS = Object.freeze([
    'restricted_page', 'needs_permission', 'no_media', 'no_focused_field',
    'autoplay_blocked', 'unsupported', 'main_unavailable', 'rate_limited', 'not_skippable_yet',
    'needs_trusted', 'unknown_action',
  ]);
  PR.isTop = (() => { try { return g.top === g.self; } catch { return false; } })();

  const handlers = new Map(); // prefix -> fn
  const providers = [];

  const normPrefix = (p) => String(p).replace(/\.\*?$/, '');
  PR.register = (prefix, handler) => {
    if (typeof prefix !== 'string' || !prefix || typeof handler !== 'function') return false;
    handlers.set(normPrefix(prefix), handler);
    return true;
  };
  PR.registerState = (fn) => {
    if (typeof fn !== 'function') return false;
    providers.push(fn);
    return true;
  };

  const fail = (error, info) => (info === undefined ? { ok: false, error } : { ok: false, error, info });
  // Coerce whatever a handler returned into the {ok, error?, info?} wire shape.
  PR.normalizeReply = (r) => {
    if (!r || typeof r !== 'object' || typeof r.ok !== 'boolean') return fail('unsupported', 'bad handler reply');
    if (r.ok) return r.info === undefined ? { ok: true } : { ok: true, info: r.info };
    if (PR.ERRORS.includes(r.error)) {
      const o = r.info === undefined ? { ok: false, error: r.error } : { ok: false, error: r.error, info: r.info };
      // click_ignored carries the button centre (top-frame viewport CSS px) for the background's trusted click; it never reaches the phone.
      if (r.info === 'click_ignored' && r.point && Number.isFinite(r.point.x) && Number.isFinite(r.point.y)) o.point = { x: r.point.x, y: r.point.y };
      return o;
    }
    return fail('unsupported', r.error === undefined ? r.info : String(r.error));
  };

  PR.findHandler = (action) => {
    let best = null;
    for (const [prefix, fn] of handlers) {
      if ((action === prefix || action.startsWith(`${prefix}.`)) && (!best || prefix.length > best[0].length)) best = [prefix, fn];
    }
    return best && best[1];
  };

  // -> Promise<reply> | PR.SKIP (sync, returned directly, not wrapped)
  PR.dispatch = (action, args) => {
    try {
      if (typeof action !== 'string') return Promise.resolve(fail('unsupported'));
      const fn = PR.findHandler(action);
      if (!fn) return Promise.resolve(fail('unsupported', 'no handler'));
      if (PR.debug) PR.log('cmd', action, args && typeof args === 'object' ? Object.keys(args) : []); // arg names only, never values (key.text)
      const out = fn(action, args && typeof args === 'object' ? args : {}, { frameIsTop: PR.isTop });
      if (out === PR.SKIP) return PR.SKIP;
      return Promise.resolve(out).then(
        (r) => (r === PR.SKIP ? fail('unsupported') : PR.normalizeReply(r)),
        (e) => fail('unsupported', String((e && e.message) || e).slice(0, 120)),
      );
    } catch (e) {
      return Promise.resolve(fail('unsupported', String((e && e.message) || e).slice(0, 120)));
    }
  };

  PR.collectState = () => {
    const st = { site: 'none', hasMedia: false };
    for (const p of providers) {
      try { Object.assign(st, p() || {}); } catch { /* a bad provider must not break the others */ }
    }
    return st;
  };

  // ---- state diff + throttle (pure; unit-tested) ----
  // -> 'major' (any non-time field changed or first state) | 'time' (currentTime moved enough) | null
  PR.diffState = (prev, next, stepSec = 1) => {
    if (!prev) return 'major';
    for (const k of new Set([...Object.keys(prev), ...Object.keys(next)])) {
      if (k !== 'currentTime' && prev[k] !== next[k]) return 'major';
    }
    const d = Math.abs((next.currentTime || 0) - (prev.currentTime || 0));
    return d >= (next.playing ? stepSec : 0.25) ? 'time' : null;
  };

  // Coalescing pusher. request() schedules one flush; flush sends only if diffState says so and at least minGapMs
  // passed since the previous send. All time sources are injectable.
  PR.createPusher = ({ collect, send, baseline = null, minGapMs = 250, stepSec = 1,
    now = () => Date.now(), setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (t) => clearTimeout(t) }) => {
    let last = baseline;
    let lastAt = -Infinity;
    let timer = null;
    const flush = () => {
      timer = null;
      let st;
      try { st = collect(); } catch { return false; }
      if (!st || !PR.diffState(last, st, stepSec)) return false;
      last = st;
      lastAt = now();
      try { send(st); } catch { /* receiver gone */ }
      return true;
    };
    return {
      request() {
        if (timer !== null) return;
        timer = setTimer(flush, Math.max(0, lastAt + minGapMs - now()));
      },
      flush,
      cancel() { if (timer !== null) { clearTimer(timer); timer = null; } },
    };
  };

  const rt = () => { try { return g.chrome && g.chrome.runtime && g.chrome.runtime.id ? g.chrome.runtime : null; } catch { return null; } };
  const sendToSw = (msg) => {
    const r = rt();
    if (!r) return;
    try { r.sendMessage(msg, () => { void (r.lastError); }); } catch { /* extension context invalidated */ }
  };
  const pusher = PR.createPusher({
    collect: () => PR.collectState(),
    send: (state) => sendToSw({ pr: 'state', state }),
    baseline: { site: 'none', hasMedia: false }, // an idle frame never pushes
  });
  PR.requestPush = () => pusher.request();

  PR.onMessage = (msg, sender, sendResponse) => {
    try {
      const r = rt();
      if (!r || !sender || sender.id !== r.id || !msg || typeof msg !== 'object') return false;
      if (msg.pr === 'ping') { sendResponse({ ok: true, top: PR.isTop }); return false; }
      if (msg.pr === 'getState') { sendResponse({ ok: true, state: PR.collectState() }); return false; }
      if (msg.pr !== 'cmd') return false;
      const out = PR.dispatch(msg.action, msg.args);
      if (out === PR.SKIP) return false;
      out.then((reply) => { try { sendResponse(reply); } catch { /* port closed */ } });
      return true; // async reply
    } catch {
      try { sendResponse(fail('unsupported')); } catch { /* ignore */ }
      return false;
    }
  };
  const r0 = rt();
  if (r0 && r0.onMessage) r0.onMessage.addListener(PR.onMessage);
})();
