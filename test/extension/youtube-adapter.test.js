// YouTube adapter + MAIN bridge tests with a fake DOM / fake player in node:vm.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const src = (f) => readFileSync(new URL(`../../extension/${f}`, import.meta.url), 'utf8');
const j = (x) => JSON.parse(JSON.stringify(x));

// ---------- fake DOM ----------
const rect = (w, h) => ({ width: w, height: h, left: 10, top: 10 });
function fakeBtn(over = {}) {
  const b = { isConnected: true, clicks: 0, events: [], textContent: '', getAttribute: () => null,
    getBoundingClientRect: () => rect(80, 30), click() { b.clicks++; if (b.onClick) b.onClick(); },
    dispatchEvent(e) { b.events.push(e.type); return true; }, ...over };
  return b;
}
// table: selector -> [elements]. Both the document and the player answer from it.
function fakeRoot(table) {
  return {
    querySelector: (s) => (table[s] || [])[0] || null,
    querySelectorAll: (s) => table[s] || [],
  };
}
function fakeDom({ classes = [], table = {} } = {}) {
  const root = fakeRoot(table);
  const player = { ...root, classList: { contains: (c) => classes.includes(c) } };
  table['#movie_player'] = [player];
  const listeners = {};
  const doc = { ...root, addEventListener: (t, f) => { (listeners[t] ??= []).push(f); },
    dispatchEvent(e) { (listeners[e.type] || []).forEach((f) => f(e)); return true; } };
  return { doc, player, table, listeners, classes };
}

// ---------- bridge (MAIN world) ----------
function mainEnv() {
  const out = [];
  const listeners = {};
  class CE { constructor(type, init) { this.type = type; this.detail = init && init.detail; } }
  const document = {
    addEventListener: (t, f) => { (listeners[t] ??= []).push(f); },
    dispatchEvent(e) { if (e.type === '__pr_res') out.push(JSON.parse(e.detail)); return true; },
    getElementById: () => null,
  };
  const ctx = { console, JSON, Object, Map, Array, Number, String, Math, Error, Infinity, CustomEvent: CE, document };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(src('main-world/bridge-main.js'), ctx);
  const req = (o) => listeners.__pr_req.forEach((f) => f({ detail: typeof o === 'string' ? o : JSON.stringify(o) }));
  return { ctx, out, req, document };
}

test('bridge: only registered namespace/method pairs run; no eval, no prototype access', () => {
  const e = mainEnv();
  const calls = [];
  assert.equal(e.ctx.__prRegister('t', { echo: (a) => { calls.push(a); return a; }, boom() { throw new Error('bad'); }, notfn: 5 }), true);
  e.req({ id: 'a', ns: 't', method: 'echo', args: ['hi'] });
  e.req({ id: 'b', ns: 't', method: 'boom', args: [] });
  e.req({ id: 'c', ns: 't', method: 'notfn' });
  e.req({ id: 'd', ns: 'zz', method: 'echo' });
  e.req({ id: 'e', ns: 't', method: 'constructor' });
  e.req({ id: 'f', ns: 't', method: 'toString' });
  e.req({ id: 'g', ns: 't', method: 'echo', args: [{ x: 1 }] });
  e.req({ id: 'h', ns: 't', method: 'echo', args: ['x'.repeat(500)] });
  e.req({ id: 'i', ns: 't.__proto__', method: 'echo' });
  e.req({ id: 'j', ns: 't', method: 'echo', args: [1, 2, 3, 4, 5] });
  e.req('not json');
  e.req({ ns: 't', method: 'echo' }); // no id
  const r = Object.fromEntries(e.out.map((x) => [x.id, x]));
  assert.deepEqual(j(r.a), { id: 'a', ok: true, result: 'hi' });
  assert.equal(r.b.ok, false);
  for (const id of ['c', 'd', 'e', 'f']) assert.deepEqual(j(r[id]), { id, ok: false, error: 'not_allowed' }, id);
  for (const id of ['g', 'h', 'j']) assert.equal(r[id].error, 'bad_args', id);
  assert.equal(r.i.error, 'bad_request');
  assert.equal(e.out.length, 10); // malformed / id-less requests get no reply
  assert.deepEqual(calls, ['hi']);
});

test('bridge: first registration of a namespace wins; ping lists namespaces', () => {
  const e = mainEnv();
  assert.equal(e.ctx.__prRegister('yt', { a: () => 1 }), true);
  assert.equal(e.ctx.__prRegister('yt', { a: () => 2 }), false);
  e.req({ id: 'p', ns: '__pr', method: 'ping' });
  e.req({ id: 'q', ns: 'yt', method: 'a' });
  assert.deepEqual(j(e.out[0].result), ['yt']);
  assert.equal(e.out[1].result, 1);
});

// ---------- youtube-main wrapper with a fake player ----------
function fakePlayer(over = {}) {
  const log = [];
  const s = { state: 1, time: 50, dur: 200, vol: 80, muted: false, rate: 1, rates: [0.25, 0.5, 1, 1.5, 2], ...over };
  const p = {
    getPlayerState: () => s.state, getCurrentTime: () => s.time, getDuration: () => s.dur, getVolume: () => s.vol,
    isMuted: () => s.muted, getPlaybackRate: () => s.rate, getAvailablePlaybackRates: () => s.rates,
    getVideoData: () => ({ title: 'T', author: 'A', video_id: 'abc' }), getPlaylist: () => s.pl || null, getPlaylistIndex: () => s.idx ?? -1,
    playVideo: () => log.push('play'), pauseVideo: () => log.push('pause'), seekTo: (t) => { s.time = t; log.push(['seek', t]); },
    setVolume: (v) => { s.vol = v; }, mute: () => { s.muted = true; }, unMute: () => { s.muted = false; },
    setPlaybackRate: (r) => { s.rate = r; }, nextVideo: () => log.push('next'), previousVideo: () => log.push('prev'),
  };
  return { p, s, log };
}
function ytMain(fp) {
  const e = mainEnv();
  e.document.getElementById = (id) => (id === 'movie_player' ? fp.p : null);
  vm.runInContext(src('main-world/youtube-main.js'), e.ctx);
  const call = (method, args = []) => { e.out.length = 0; e.req({ id: 'x', ns: 'yt', method, args }); return e.out[0]; };
  return { call };
}

test('youtube-main: wraps the player API', () => {
  const fp = fakePlayer();
  const { call } = ytMain(fp);
  assert.deepEqual(j(call('snapshot').result), { state: 1, time: 50, duration: 200, volume: 80, muted: false, rate: 1, title: 'T', author: 'A', videoId: 'abc', plLength: 0, plIndex: -1 });
  assert.equal(call('toggle').result, false); assert.deepEqual(fp.log, ['pause']);
  call('seekBy', [-100]); assert.deepEqual(fp.log.at(-1), ['seek', 0]);
  call('seekBy', [1000]); assert.deepEqual(fp.log.at(-1), ['seek', 200]);
  assert.equal(call('volumeBy', [0.3]).result, 100);
  fp.s.muted = true; call('volumeSet', [0.5]); assert.equal(fp.s.vol, 50); assert.equal(fp.s.muted, false);
  assert.equal(call('rateStep', [1]).result, 1.5);
  assert.equal(call('rateSet', [1.8]).result, 2);
  assert.equal(call('rateStep', [-1]).result, 1.5);
  assert.equal(call('seekTo', [Infinity]) .ok, false); // JSON turns Infinity into null -> bad_args
  assert.equal(call('muteToggle').result, true);
});

test('youtube-main: missing player is an error, not a throw', () => {
  const e = mainEnv();
  vm.runInContext(src('main-world/youtube-main.js'), e.ctx);
  e.req({ id: 'z', ns: 'yt', method: 'play' });
  assert.deepEqual(j(e.out[0]), { id: 'z', ok: false, error: 'no_player' });
  e.out.length = 0; e.req({ id: 'y', ns: 'yt', method: 'snapshot' });
  assert.equal(e.out[0].ok, true); // snapshot degrades to defaults
});

// ---------- adapter (isolated world) ----------
function adapterEnv({ classes = [], table = {}, bridgeReply, path, hostname = 'www.youtube.com' } = {}) {
  const dom = fakeDom({ classes, table });
  const sent = [];
  const listeners = [];
  class CE { constructor(type, init) { this.type = type; this.detail = init && init.detail; } }
  const ctx = {
    console, Date, Math, JSON, Object, Set, Map, Promise, Number, String, Array, Infinity, NaN, RegExp,
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, CustomEvent: CE,
    innerWidth: 1280, innerHeight: 720, navigator: {}, location: { hostname, pathname: path },
    document: { title: 'x', fullscreenElement: null, ...dom.doc,
      querySelectorAll: (s) => (s === 'video, audio' ? [] : dom.doc.querySelectorAll(s)) },
    chrome: { runtime: { id: 'ext', lastError: undefined, sendMessage: (m, cb) => { sent.push(m); cb?.(); }, onMessage: { addListener: (f) => listeners.push(f) } } },
  };
  // The fake MAIN world: answers __pr_req on the same document.
  const reqLog = [];
  const origDispatch = ctx.document.dispatchEvent;
  ctx.document.dispatchEvent = (e) => {
    if (e.type === '__pr_req') {
      const r = JSON.parse(e.detail);
      reqLog.push(r);
      const res = bridgeReply ? bridgeReply(r) : { ok: true, result: null };
      if (res) origDispatch(new CE('__pr_res', { detail: JSON.stringify({ id: r.id, ...res }) }));
      return true;
    }
    return origDispatch(e);
  };
  ctx.self = ctx; ctx.top = ctx;
  vm.createContext(ctx);
  for (const f of ['content/core.js', 'content/media-generic.js', 'content/adapters/youtube.js']) vm.runInContext(src(f), ctx, { filename: f });
  return { ctx, PR: ctx.PR, dom, reqLog, sent };
}
const skipBtn = (over) => fakeBtn(over);

test('selectors: covers current and older skip variants, ids starting with skip-button', () => {
  const e = adapterEnv({ classes: ['ad-showing'] });
  const S = e.PR.youtube.SELECTORS.skip;
  for (const s of ['.ytp-skip-ad-button', '.ytp-ad-skip-button', '.ytp-ad-skip-button-modern', '.ytp-ad-skip-button-container button', 'button[id^="skip-button"]']) {
    assert.ok(S.includes(s), s);
    const env = adapterEnv({ classes: ['ad-showing'], table: { [s]: [skipBtn()] } });
    assert.equal(env.PR.youtube.adState().canSkipAd, true, s);
  }
});

test('ad state: ad-showing class, visibility and countdown parsing', () => {
  const none = adapterEnv();
  assert.deepEqual(j({ ...none.PR.youtube.adState(), skipButton: null }), { adShowing: false, skipButton: null, canSkipAd: false, countdown: null });
  const hidden = adapterEnv({ classes: ['ad-showing'], table: { '.ytp-skip-ad-button': [skipBtn({ getBoundingClientRect: () => rect(0, 0) })] } });
  assert.equal(hidden.PR.youtube.adState().canSkipAd, false);
  const detached = adapterEnv({ classes: ['ad-interrupting'], table: { '.ytp-skip-ad-button': [skipBtn({ isConnected: false })] } });
  assert.equal(detached.PR.youtube.adState().adShowing, true);
  assert.equal(detached.PR.youtube.adState().canSkipAd, false);
  // a skip button without an ad is ignored (never click a stray button)
  const stray = adapterEnv({ table: { '.ytp-skip-ad-button': [skipBtn()] } });
  assert.equal(stray.PR.youtube.adState().canSkipAd, false);
  const cd = adapterEnv({ classes: ['ad-showing'], table: { '.ytp-ad-preview-text': [fakeBtn({ textContent: 'Skip in 5' })] } });
  assert.equal(cd.PR.youtube.adState().countdown, 5);
  assert.equal(cd.PR.youtube.parseCountdown('You can skip to video in 12'), 12);
  assert.equal(cd.PR.youtube.parseCountdown('Ad'), null);
});

test('skip ad: clicks the visible YouTube button once', async () => {
  const b = skipBtn();
  const e = adapterEnv({ classes: ['ad-showing'], table: { '.ytp-ad-skip-button-modern': [b] } });
  b.onClick = () => { e.dom.classes.length = 0; }; // the click works: ad ends
  const r = await e.PR.dispatch('media.skipAd', {});
  assert.deepEqual(j(r), { ok: true });
  assert.equal(b.clicks, 1);
  assert.deepEqual(b.events, []);
});

test('skip ad: sequence works after an ignored click', async () => {
  const b = skipBtn();
  const e = adapterEnv({ classes: ['ad-showing'], table: { '.ytp-skip-ad-button': [b] } });
  e.ctx.PointerEvent = class { constructor(t) { this.type = t; } };
  e.ctx.MouseEvent = class { constructor(t) { this.type = t; } };
  b.dispatchEvent = (ev) => { b.events.push(ev.type); if (ev.type === 'click') e.dom.classes.length = 0; };
  const r = await e.PR.youtube.skipAd({ wait: () => Promise.resolve() });
  assert.deepEqual(j(r), { ok: true, info: 'sequence' });
});

test('skip ad: both attempts ignored -> click_ignored with the button centre', async () => {
  const b = skipBtn();
  const e = adapterEnv({ classes: ['ad-showing'], table: { '.ytp-skip-ad-button': [b] } });
  e.ctx.PointerEvent = class { constructor(t) { this.type = t; } };
  e.ctx.MouseEvent = class { constructor(t) { this.type = t; } };
  const r = await e.PR.youtube.skipAd({ wait: () => Promise.resolve() });
  assert.equal(r.ok, false); assert.equal(r.error, 'unsupported'); assert.equal(r.info, 'click_ignored');
  assert.deepEqual(j(r.point), { x: Math.round(b.getBoundingClientRect().left + b.getBoundingClientRect().width / 2), y: Math.round(b.getBoundingClientRect().top + b.getBoundingClientRect().height / 2) });
  assert.equal(b.clicks, 1);
  assert.deepEqual(b.events, ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
  const via = j(await e.PR.dispatch('media.skipAd', {})); // router-facing reply keeps the point
  assert.equal(via.info, 'click_ignored'); assert.ok(Number.isFinite(via.point.x));
});

test('skip ad: ad showing but not skippable yet -> not_skippable_yet with seconds', async () => {
  const e = adapterEnv({ classes: ['ad-showing'], table: { '.ytp-ad-preview-text': [fakeBtn({ textContent: 'Skip in 4' })],
    '.ytp-skip-ad-button': [skipBtn({ getBoundingClientRect: () => rect(0, 0) })] } });
  assert.deepEqual(j(await e.PR.dispatch('media.skipAd', {})), { ok: false, error: 'not_skippable_yet', info: '4' });
  const e2 = adapterEnv({ classes: ['ad-showing'] });
  assert.deepEqual(j(await e2.PR.dispatch('media.skipAd', {})), { ok: false, error: 'not_skippable_yet' });
});

test('skip ad: no ad -> unsupported/no_ad; never seeks or clicks anything', async () => {
  const b = skipBtn();
  const e = adapterEnv({ table: { '.ytp-skip-ad-button': [b] } });
  assert.deepEqual(j(await e.PR.dispatch('media.skipAd', {})), { ok: false, error: 'unsupported', info: 'no_ad' });
  assert.equal(b.clicks, 0);
  assert.equal(e.reqLog.filter((r) => /seek/.test(r.method)).length, 0);
});

test('seeking is refused during an ad (R10)', async () => {
  const e = adapterEnv({ classes: ['ad-showing'] });
  assert.deepEqual(j(await e.PR.dispatch('media.seekBy', { seconds: 10 })), { ok: false, error: 'unsupported', info: 'ad_showing' });
  assert.equal(e.reqLog.filter((r) => /seek/.test(r.method)).length, 0);
});

test('state: canSkipAd / adShowing / adSkipIn / canNext / canPrev', async () => {
  const e = adapterEnv({ classes: ['ad-showing'], table: { '.ytp-ad-preview-text': [fakeBtn({ textContent: '7' })] } });
  let st = e.PR.collectState();
  assert.equal(st.site, 'youtube');
  assert.deepEqual([st.adShowing, st.adPlaying, st.canSkipAd, st.adSkipIn, st.canNext], [true, true, false, 7, false]);
  const e2 = adapterEnv({ table: { '.ytp-next-button': [fakeBtn()] } });
  st = e2.PR.collectState();
  assert.deepEqual([st.adShowing, st.canSkipAd, st.canNext, st.canPrev], [false, false, true, false]);
  // playlist info from the cached snapshot
  const e3 = adapterEnv({ bridgeReply: (r) => (r.method === 'snapshot' ? { ok: true, result: { title: 'Vid', author: 'Chan', plLength: 3, plIndex: 1 } } : { ok: true }) });
  await e3.PR.youtube.refresh();
  st = e3.PR.collectState();
  assert.deepEqual([st.canNext, st.canPrev, st.title, st.artist], [true, true, 'Vid', 'Chan']);
});

test('actions go through the bridge; failure falls back to generic with info:fallback', async () => {
  const e = adapterEnv({ bridgeReply: (r) => (r.method === 'toggle' ? { ok: true, result: false } : { ok: false, error: 'no_player' }) });
  assert.deepEqual(j(await e.PR.dispatch('media.toggle', {})), { ok: true }); // player API path needs no <video>
  const vid = { paused: false, ended: false, readyState: 4, volume: 1, muted: false, playbackRate: 1, currentTime: 10, duration: 100, style: { cssText: '' },
    getAttribute: () => null, getBoundingClientRect: () => ({ left: 0, top: 0, right: 640, bottom: 360 }), pause() { this.paused = true; } };
  e.ctx.document.querySelectorAll = (s) => (s === 'video, audio' ? [vid] : []);
  e.PR.media.extra.add(vid);
  assert.deepEqual(j(await e.PR.dispatch('media.toggle', {})), { ok: true });
  assert.deepEqual(j(await e.PR.dispatch('media.pause', {})), { ok: true, info: 'fallback' });
  assert.equal(vid.paused, true);
});

test('bridge client: times out to main_unavailable and ignores unknown ids', async () => {
  const e = adapterEnv({ bridgeReply: () => null });
  const b = e.PR.youtube.createBridge({ timeoutMs: 20, document: e.ctx.document, Event: e.ctx.CustomEvent });
  assert.deepEqual(j(await b.call('yt', 'play')), { ok: false, error: 'main_unavailable' });
  e.ctx.document.dispatchEvent(new e.ctx.CustomEvent('__pr_res', { detail: JSON.stringify({ id: 'nope', ok: true }) }));
});

test('navigation rebinds and refreshes', async () => {
  const e = adapterEnv({ bridgeReply: () => ({ ok: true, result: { title: 'N', author: 'M', plLength: 0, plIndex: -1 } }) });
  const before = e.reqLog.length;
  e.dom.listeners['yt-navigate-finish'][0]({});
  await new Promise((r) => setImmediate(r));
  assert.ok(e.reqLog.length > before);
  assert.equal(e.PR.collectState().title, 'N');
});

test('hidden leftover #movie_player on /shorts or home is not driven; /watch and visible players are', () => {
  const site = (o) => adapterEnv(o).PR.collectState().site;
  assert.equal(site({ path: '/watch' }), 'youtube');
  assert.equal(site({ path: '/embed/abc' }), 'youtube');
  assert.equal(site({ path: '/embed/abc', hostname: 'www.youtube-nocookie.com' }), 'youtube'); // privacy-enhanced embeds
  assert.notEqual(site({ path: '/embed/abc', hostname: 'www.youtube-nocookie.com.evil.test' }), 'youtube');
  assert.notEqual(site({ path: '/shorts/xyz' }), 'youtube');
  assert.notEqual(site({ path: '/' }), 'youtube');
  const vis = adapterEnv({ path: '/shorts/xyz' });
  vis.dom.player.getBoundingClientRect = () => ({ width: 300, height: 200 });
  assert.equal(vis.PR.collectState().site, 'youtube');
});

test('youtube-main: a hidden #movie_player off /watch is "no_player"', () => {
  const fp = fakePlayer();
  fp.p.getBoundingClientRect = () => ({ width: 0, height: 0 });
  const e = ytMain(fp);
  assert.equal(e.call('play').ok, true); // location unknown (older fakes): unchanged behaviour
  const hidden = mainEnv();
  hidden.ctx.location = { pathname: '/shorts/x' };
  hidden.document.getElementById = () => fp.p;
  vm.runInContext(src('main-world/youtube-main.js'), hidden.ctx);
  hidden.req({ id: 'q', ns: 'yt', method: 'play', args: [] });
  assert.deepEqual(j(hidden.out[0]), { id: 'q', ok: false, error: 'no_player' });
  hidden.ctx.location = { pathname: '/watch' };
  hidden.out.length = 0; hidden.req({ id: 'r', ns: 'yt', method: 'play', args: [] });
  assert.equal(hidden.out[0].ok, true);
});
