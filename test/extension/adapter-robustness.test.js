// T15 acceptance: for each adapter, break one selector (absent element or overridden SELECTORS) and assert a graceful
// fallback / unsupported reply, never a throw. The MAIN-world bridge is dead (no answers), so the bridge path times out.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const src = (f) => readFileSync(new URL(`../../extension/${f}`, import.meta.url), 'utf8');
const j = (x) => JSON.parse(JSON.stringify(x));
const rect = (w, h) => ({ width: w, height: h, left: 0, top: 0, right: w, bottom: h });

function el(over = {}) {
  const e = { isConnected: true, clicks: 0, textContent: '', getAttribute: () => null, getBoundingClientRect: () => rect(80, 30),
    click() { e.clicks++; }, dispatchEvent: () => true, classList: { contains: () => false }, querySelector: () => null, querySelectorAll: () => [], ...over };
  return e;
}
function video() {
  const v = { paused: true, ended: false, readyState: 4, src: 'blob:x', currentSrc: 'blob:x', currentTime: 10, duration: 600,
    playbackRate: 1, volume: 1, muted: false, isConnected: true, getBoundingClientRect: () => rect(1280, 720),
    getAttribute: () => null, hasAttribute: () => false, matches: () => false, closest: () => null,
    play() { v.paused = false; return Promise.resolve(); }, pause() { v.paused = true; } };
  return v;
}

function env(file, { host, pathname = '/', table = {} }) {
  const v = video();
  const logs = [];
  const ctx = {
    console: { debug: (...a) => logs.push(a), log() {}, warn() {}, error() {} },
    Date, Math, JSON, Object, Set, Map, Promise, Number, String, Array, Infinity, NaN, RegExp, Error,
    setTimeout: (f) => setTimeout(f, 1), clearTimeout, setInterval: () => 1, clearInterval() {},
    innerWidth: 1280, innerHeight: 720, navigator: {}, location: { hostname: host, pathname },
    document: { title: 'x', fullscreenElement: null, addEventListener() {}, dispatchEvent: () => true,
      querySelector: (s) => (table[s] || [])[0] || null,
      querySelectorAll: (s) => (s === 'video, audio' ? [v] : table[s] || []) },
    chrome: { runtime: { id: 'ext', lastError: undefined, sendMessage: (m, cb) => cb?.(), onMessage: { addListener() {} } } },
  };
  ctx.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } };
  ctx.MouseEvent = class { constructor(type) { this.type = type; } };
  ctx.self = ctx; ctx.top = ctx;
  vm.createContext(ctx);
  for (const f of ['content/core.js', 'content/media-generic.js', file]) vm.runInContext(src(f), ctx, { filename: f });
  return { PR: ctx.PR, ctx, v, logs, call: async (a, args = {}) => j(await ctx.PR.dispatch(`media.${a}`, args)) };
}

test('youtube: player selector broken -> generic path, skip/next unsupported', async () => {
  const e = env('content/adapters/youtube.js', { host: 'www.youtube.com' });
  // adapter does not match without #movie_player: generic runs. Now make it match, then break the bridge.
  const e2 = env('content/adapters/youtube.js', { host: 'www.youtube.com', table: { '#movie_player': [el()] } });
  assert.equal((await e2.call('play')).info, 'fallback');
  assert.equal(e2.v.paused, false);
  assert.equal((await e2.call('skipAd')).error, 'unsupported');
  assert.equal((await e2.call('next')).error, 'unsupported');
  e2.PR.youtube.SELECTORS.next = null; // overridden to garbage: must not throw
  const r = await e2.call('next');
  assert.equal(r.ok, false);
  assert.equal((await e.call('play')).ok, true);
});

test('netflix: bridge dead -> play falls back, seek is unsupported and never writes currentTime', async () => {
  const e = env('content/adapters/netflix.js', { host: 'www.netflix.com', pathname: '/watch/1' });
  assert.equal((await e.call('play')).info, 'fallback');
  const s = await e.call('seekTo', { seconds: 99 });
  assert.equal(s.ok, false);
  assert.equal(e.v.currentTime, 10);
  // broken selectors: skip button gone, next selector list corrupted (throws inside the adapter)
  assert.equal((await e.call('skipAd')).error, 'unsupported');
  e.PR.netflix.SELECTORS.next = null;
  const n = await e.call('next');
  assert.equal(n.ok, false); assert.equal(n.error, 'unsupported');
  e.PR.netflix.SELECTORS.skip = null;
  const k = await e.call('skipAd');
  assert.equal(k.ok, false);
  assert.equal(e.v.currentTime, 10);
});

test('prime: container selectors broken -> generic video with info:fallback; ad/next selectors broken -> unsupported', async () => {
  const e = env('content/adapters/prime.js', { host: 'www.primevideo.com' });
  assert.equal((await e.call('play')).info, 'fallback');
  assert.equal((await e.call('skipAd')).error, 'unsupported');
  assert.equal((await e.call('next')).error, 'unsupported');
  e.PR.prime.SELECTORS.adSkip = null; e.PR.prime.SELECTORS.next = undefined;
  assert.equal((await e.call('skipAd')).ok, false);
  assert.equal((await e.call('next')).ok, false);
  assert.equal((await e.call('volumeSet', { value: 0.5 })).ok, true);
});

test('spotify: progress/next selectors broken -> bridge dead -> generic fallback / unsupported', async () => {
  const pp = el({ getAttribute: (n) => (n === 'aria-label' ? 'Play' : null) });
  const e = env('content/adapters/spotify.js', { host: 'open.spotify.com', table: { '[data-testid="control-button-playpause"]': [pp] } });
  const s = await e.call('seekTo', { seconds: 30 });
  assert.deepEqual(s, { ok: true, info: 'fallback' });
  assert.equal(e.v.currentTime, 30);
  const n = await e.call('next');
  assert.equal(n.ok, false); assert.equal(n.error, 'unsupported');
  e.PR.spotify.SELECTORS.mute = null; // corrupt: lookup throws inside the UI path
  const m = await e.call('muteToggle');
  assert.equal(m.ok, true); assert.equal(m.info, 'fallback');
});

test('debug flag: silent when off, logs selector + path when on, never action args', async () => {
  const pp = el({ getAttribute: (n) => (n === 'aria-label' ? 'Play' : null) });
  const t = { '[data-testid="control-button-playpause"]': [pp] };
  const off = env('content/adapters/spotify.js', { host: 'open.spotify.com', table: t });
  await off.call('seekTo', { seconds: 5 });
  assert.equal(off.logs.length, 0);
  const on = env('content/adapters/spotify.js', { host: 'open.spotify.com', table: t });
  on.PR.debug = true;
  await on.call('seekTo', { seconds: 5 });
  await on.PR.dispatch('media.next', { secret: 'hunter2' });
  const flat = JSON.stringify(on.logs);
  assert.match(flat, /select/); assert.match(flat, /path=/); assert.equal(flat.includes('hunter2'), false);
});

test('debug flag is read from localStorage pr.debug', () => {
  const ctx = { console, localStorage: { getItem: (k) => (k === 'pr.debug' ? '1' : null) }, chrome: { runtime: { id: 'x', onMessage: { addListener() {} }, sendMessage() {} } } };
  ctx.self = ctx; ctx.top = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(src('content/core.js'), ctx);
  assert.equal(ctx.PR.debug, true);
});
