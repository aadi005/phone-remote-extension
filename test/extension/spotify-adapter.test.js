// Spotify adapter + media-hook-main.js tests with a fake DOM / fake hooked media in node:vm.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const src = (f) => readFileSync(new URL(`../../extension/${f}`, import.meta.url), 'utf8');
const j = (x) => JSON.parse(JSON.stringify(x));

function el(attrs = {}, over = {}) {
  const e = { attrs: { ...attrs }, clicks: 0, textContent: '', events: [], getAttribute: (k) => (k in e.attrs ? e.attrs[k] : null),
    click() { e.clicks++; if (e.onClick) e.onClick(); }, dispatchEvent(ev) { e.events.push(ev.type); return true; }, ...over };
  return e;
}
function range(max, value) {
  const e = el({}, { max: String(max), min: '0', value: String(value), sets: [] });
  return e;
}
const TID = (id) => `[data-testid="${id}"]`;

function env({ table = {}, bridgeReply, title = 'Spotify' } = {}) {
  const listeners = {};
  class CE { constructor(type, init) { this.type = type; this.detail = init && init.detail; } }
  class Ev { constructor(type) { this.type = type; } }
  // Native value setter lives on HTMLInputElement.prototype; record what it is called with.
  const HTMLInputElement = { prototype: {} };
  Object.defineProperty(HTMLInputElement.prototype, 'value', { set(v) { this._native = v; this.value2 = v; }, get() { return this.value2; }, configurable: true });
  const doc = {
    title, fullscreenElement: null,
    querySelector: (s) => (table[s] || [])[0] || null,
    querySelectorAll: (s) => (s === 'video, audio' ? [] : table[s] || []),
    addEventListener: (t, f) => { (listeners[t] ??= []).push(f); },
    dispatchEvent(e) { (listeners[e.type] || []).forEach((f) => f(e)); return true; },
  };
  const reqLog = [];
  const origDispatch = doc.dispatchEvent;
  doc.dispatchEvent = (e) => {
    if (e.type === '__pr_req') {
      const r = JSON.parse(e.detail);
      reqLog.push(r);
      const res = bridgeReply ? bridgeReply(r) : { ok: false, error: 'not_allowed' };
      if (res) origDispatch(new CE('__pr_res', { detail: JSON.stringify({ id: r.id, ...res }) }));
      return true;
    }
    return origDispatch(e);
  };
  const ctx = {
    console, Date, Math, JSON, Object, Set, Map, Promise, Number, String, Array, Infinity, NaN, RegExp,
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, CustomEvent: CE, Event: Ev, HTMLInputElement,
    innerWidth: 1280, innerHeight: 720, navigator: {}, location: { hostname: 'open.spotify.com' }, document: doc,
    chrome: { runtime: { id: 'ext', lastError: undefined, sendMessage: (m, cb) => cb?.(), onMessage: { addListener() {} } } },
  };
  ctx.self = ctx; ctx.top = ctx;
  vm.createContext(ctx);
  for (const f of ['content/core.js', 'content/media-generic.js', 'content/adapters/spotify.js']) vm.runInContext(src(f), ctx, { filename: f });
  return { ctx, PR: ctx.PR, reqLog };
}
const base = (over = {}) => ({
  [TID('control-button-playpause')]: [el({ 'aria-label': 'Pause' })],
  [TID('control-button-skip-forward')]: [el({ 'aria-label': 'Next' })],
  [TID('control-button-skip-back')]: [el({ 'aria-label': 'Previous' })],
  [TID('volume-bar-toggle-mute-button')]: [el({ 'aria-label': 'Mute' })],
  ...over,
});
const settle = () => new Promise((r) => setTimeout(r, 5));
const snapReply = (extra = {}) => (r) => (r.method === 'snapshot'
  ? { ok: true, result: { time: 30, duration: 200, paused: false, volume: 0.5, muted: false, ...extra } } : { ok: true, result: true });

test('state: title/artist, playing from aria-label, canNext/canPrev from disabled', () => {
  const t = base({
    [TID('context-item-info-title')]: [el({}, { textContent: 'Song A' })],
    [TID('context-item-info-subtitles')]: [el({}, { textContent: 'Artist B' })],
  });
  t[TID('control-button-skip-back')][0].disabled = true;
  const e = env({ table: t });
  const s = j(e.PR.spotify.getState());
  assert.equal(s.title, 'Song A'); assert.equal(s.artist, 'Artist B');
  assert.equal(s.playing, true); assert.equal(s.canNext, true); assert.equal(s.canPrev, false);
  assert.equal(s.canSkipAd, false); assert.equal(s.adShowing, false);
  t[TID('control-button-playpause')][0].attrs['aria-label'] = 'Play';
  assert.equal(e.PR.spotify.getState().playing, false);
});

test('state: title falls back to document.title; time/duration from clock text; mute from label', () => {
  const t = base({
    [TID('playback-position')]: [el({}, { textContent: '1:05' })],
    [TID('playback-duration')]: [el({}, { textContent: '3:20' })],
  });
  t[TID('volume-bar-toggle-mute-button')][0].attrs['aria-label'] = 'Unmute';
  const e = env({ table: t, title: 'Song X • Artist Y' });
  const s = j(e.PR.spotify.getState());
  assert.equal(s.title, 'Song X'); assert.equal(s.artist, 'Artist Y');
  assert.equal(s.currentTime, 65); assert.equal(s.duration, 200); assert.equal(s.muted, true);
  assert.equal(e.PR.spotify.parseClock('1:02:03'), 3723);
  assert.equal(e.PR.spotify.parseClock('Ad'), null);
});

test('ad detection exposes adShowing; skipAd is unsupported/not_skippable', async () => {
  const e = env({ table: base({ [TID('ad-type-ad-label')]: [el()] }) });
  assert.equal(e.PR.spotify.getState().adShowing, true);
  assert.deepEqual(j(await e.PR.dispatch('media.skipAd', {})), { ok: false, error: 'unsupported', info: 'not_skippable' });
});

test('UI buttons: play/pause respect current state, next/prev click, mute clicks', async () => {
  const t = base();
  const e = env({ table: t });
  const pp = t[TID('control-button-playpause')][0];
  assert.deepEqual(j(await e.PR.dispatch('media.play', {})), { ok: true }); assert.equal(pp.clicks, 0); // already playing
  assert.deepEqual(j(await e.PR.dispatch('media.pause', {})), { ok: true }); assert.equal(pp.clicks, 1);
  await e.PR.dispatch('media.toggle', {}); assert.equal(pp.clicks, 2);
  await e.PR.dispatch('media.next', {}); assert.equal(t[TID('control-button-skip-forward')][0].clicks, 1);
  await e.PR.dispatch('media.prev', {}); assert.equal(t[TID('control-button-skip-back')][0].clicks, 1);
  await e.PR.dispatch('media.muteToggle', {}); assert.equal(t[TID('volume-bar-toggle-mute-button')][0].clicks, 1);
  t[TID('control-button-skip-forward')][0].disabled = true;
  assert.equal((await e.PR.dispatch('media.next', {})).ok, false);
});

test('seek uses the progress range input with native setter + input/change events', async () => {
  const prog = range(1000, 100);
  const t = base({ [`${TID('playback-progressbar')} input[type=range]`]: [prog] });
  const e = env({ table: t, bridgeReply: snapReply({ time: 20, duration: 200 }) });
  await settle(); // snapshot cached: time 20 of 200
  assert.deepEqual(j(await e.PR.dispatch('media.seekBy', { seconds: 10 })), { ok: true });
  assert.equal(prog._native, '150'); // 30/200 * 1000
  assert.deepEqual(prog.events, ['input', 'change']);
  await e.PR.dispatch('media.seekTo', { seconds: 100 });
  assert.equal(prog._native, '500');
  await e.PR.dispatch('media.seekBy', { seconds: -999 });
  assert.equal(prog._native, '0');
});

test('seek falls back to the hooked element, then marks info fallback', async () => {
  const e = env({ table: base(), bridgeReply: snapReply() });
  await settle();
  const r = await e.PR.dispatch('media.seekBy', { seconds: -10 });
  assert.deepEqual(j(r), { ok: true, info: 'fallback' });
  assert.deepEqual(j(e.reqLog.at(-1)), { id: e.reqLog.at(-1).id, ns: 'media', method: 'seekBy', args: [-10] });
});

test('volume uses the volume range input; falls back to hook when the input is missing', async () => {
  const vol = range(100, 50);
  const t = base({ [`${TID('volume-bar')} input[type=range]`]: [vol] });
  const e = env({ table: t, bridgeReply: snapReply() });
  assert.equal(e.PR.spotify.getState().volume, 0.5);
  await e.PR.dispatch('media.volumeSet', { value: 0.8 }); assert.equal(vol._native, '80');
  await e.PR.dispatch('media.volumeBy', { delta: 0.1 }); assert.equal(vol._native, '60');
  assert.deepEqual(vol.events, ['input', 'change', 'input', 'change']);
  const e2 = env({ table: base(), bridgeReply: snapReply() });
  await settle();
  const r = await e2.PR.dispatch('media.volumeSet', { value: 0.3 });
  assert.deepEqual(j(r), { ok: true, info: 'fallback' });
  assert.equal(e2.reqLog.at(-1).method, 'volumeSet');
});

test('rate is unsupported', async () => {
  const e = env({ table: base() });
  assert.deepEqual(j(await e.PR.dispatch('media.rateBy', { dir: 1 })), { ok: false, error: 'unsupported' });
  assert.deepEqual(j(await e.PR.dispatch('media.rateSet', { rate: 2 })), { ok: false, error: 'unsupported' });
});

test('broken selectors: graceful failure; generic element used with info fallback when the hook is down', async () => {
  const e = env({ table: {} }); // nothing matches: adapter inactive, generic reports no media
  assert.equal((await e.PR.dispatch('media.next', {})).ok, false);
  assert.equal((await e.PR.dispatch('media.seekBy', { seconds: 5 })).error, 'no_media');
  const m = { paused: false, ended: false, currentTime: 10, duration: 100, volume: 1, muted: false, readyState: 4,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }), getAttribute: () => null };
  const e2 = env({ table: base(), bridgeReply: () => ({ ok: false, error: 'no_media' }) }); // UI present, no progress bar, hook fails
  const qa = e2.ctx.document.querySelectorAll;
  e2.ctx.document.querySelectorAll = (s) => (s === 'video, audio' ? [m] : qa(s));
  e2.PR.media.extra.add(m);
  const r = await e2.PR.dispatch('media.seekBy', { seconds: 10 });
  assert.deepEqual(j(r), { ok: true, info: 'fallback' });
  assert.equal(m.currentTime, 20);
});

// ---------- media-hook-main.js ----------
function hookEnv(withBridge = true) {
  const out = [];
  const listeners = {};
  class CE { constructor(type, init) { this.type = type; this.detail = init && init.detail; } }
  const mk = (tag) => ({ tag, paused: true, ended: false, currentTime: 0, duration: 100, volume: 1, muted: false,
    play() { this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; } });
  class HTMLMediaElement {}
  HTMLMediaElement.prototype.play = function play() { this.paused = false; return Promise.resolve('orig'); };
  const document = {
    addEventListener: (t, f) => { (listeners[t] ??= []).push(f); },
    dispatchEvent(e) { if (e.type === '__pr_res') out.push(JSON.parse(e.detail)); return true; },
    createElement(tag) { return mk(tag); },
    querySelector: () => null,
  };
  const ctx = { console, JSON, Object, Map, Array, Number, String, Math, Error, Infinity, Promise, CustomEvent: CE, document, HTMLMediaElement };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  if (withBridge) vm.runInContext(src('main-world/bridge-main.js'), ctx);
  vm.runInContext(src('main-world/media-hook-main.js'), ctx);
  const call = (method, args = [], ns = 'media') => { out.length = 0; listeners.__pr_req?.forEach((f) => f({ detail: JSON.stringify({ id: 'x', ns, method, args }) })); return out[0]; };
  return { ctx, call, document, HTMLMediaElement, mk };
}

test('media-hook: registers only the allowlisted methods on namespace media', () => {
  const h = hookEnv();
  assert.deepEqual(j(h.call('ping', [], '__pr').result), ['media']);
  for (const m of ['snapshot', 'play', 'pause', 'seekTo', 'seekBy', 'volumeSet', 'muteToggle']) {
    assert.notEqual(h.call(m, m.startsWith('seek') || m === 'volumeSet' ? [1] : []).error, 'not_allowed', m);
  }
  for (const m of ['constructor', 'toString', 'eval', 'src', 'currentTime', 'createElement', '__proto__']) {
    assert.equal(h.call(m).error, 'not_allowed', m);
  }
});

test('media-hook: tracks created/played element, snapshot + seek + volume; page behaviour preserved', async () => {
  const h = hookEnv();
  assert.equal(h.call('snapshot').error, 'no_media');
  const a = h.document.createElement('audio');
  assert.equal(h.document.createElement('div').tag, 'div');
  assert.deepEqual(j(h.call('snapshot').result), { time: 0, duration: 100, paused: true, volume: 1, muted: false });
  const b = h.document.createElement('audio');
  const ret = await h.HTMLMediaElement.prototype.play.call(b); // wrapped play calls the original and returns its value
  assert.equal(ret, 'orig'); assert.equal(b.paused, false);
  h.call('seekTo', [50]); assert.equal(b.currentTime, 50);
  h.call('seekBy', [-100]); assert.equal(b.currentTime, 0);
  h.call('seekBy', [500]); assert.equal(b.currentTime, 100);
  assert.equal(h.call('seekTo', [null]).ok, false);
  b.muted = true; h.call('volumeSet', [0.4]); assert.equal(b.volume, 0.4); assert.equal(b.muted, false);
  assert.equal(h.call('muteToggle').result, true);
  assert.equal(a.currentTime, 0);
});

test('media-hook: does nothing without the bridge', () => {
  const h = hookEnv(false);
  assert.equal(h.document.createElement.name, 'createElement');
  assert.equal(h.ctx.__prMediaHook, undefined);
});

test('seek is refused while an ad is showing (R10)', async () => {
  const prog = range(1000, 100);
  const t = base({ [TID('ad-type-ad-label')]: [el()], [`${TID('playback-progressbar')} input[type=range]`]: [prog] });
  const e = env({ table: t, bridgeReply: snapReply({ time: 20, duration: 200 }) });
  await settle();
  assert.deepEqual(j(await e.PR.dispatch('media.seekBy', { seconds: 10 })), { ok: false, error: 'unsupported', info: 'ad_showing' });
  assert.deepEqual(j(await e.PR.dispatch('media.seekTo', { seconds: 100 })), { ok: false, error: 'unsupported', info: 'ad_showing' });
  assert.equal(prog._native, undefined);
  assert.equal(e.reqLog.filter((r) => r.method === 'seekBy' || r.method === 'seekTo').length, 0);
});
