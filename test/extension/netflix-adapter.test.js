// Netflix adapter + MAIN wrapper tests with a fake netflix API and fake DOM in node:vm.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const src = (f) => readFileSync(new URL(`../../extension/${f}`, import.meta.url), 'utf8');
const j = (x) => JSON.parse(JSON.stringify(x));

test('acceptance: no direct video time assignment in netflix files', () => {
  for (const f of ['content/adapters/netflix.js', 'main-world/netflix-main.js']) {
    assert.equal(/currentTime\s*=/.test(src(f)), false, f);
  }
});

// ---------- MAIN world ----------
function mainEnv(netflix) {
  const out = [];
  const listeners = {};
  class CE { constructor(type, init) { this.type = type; this.detail = init && init.detail; } }
  const document = {
    addEventListener: (t, f) => { (listeners[t] ??= []).push(f); },
    dispatchEvent(e) { if (e.type === '__pr_res') out.push(JSON.parse(e.detail)); return true; },
  };
  const ctx = { console, JSON, Object, Map, Array, Number, String, Math, Error, Infinity, CustomEvent: CE, document, netflix };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(src('main-world/bridge-main.js'), ctx);
  vm.runInContext(src('main-world/netflix-main.js'), ctx);
  const call = (method, args = []) => {
    out.length = 0;
    listeners.__pr_req.forEach((f) => f({ detail: JSON.stringify({ id: 'x', ns: 'nf', method, args }) }));
    return out[0];
  };
  return { call, ctx };
}
function fakePlayer(over = {}) {
  const log = [];
  const s = { paused: false, time: 50000, dur: 200000, vol: 0.8, muted: false, ...over };
  const p = {
    getCurrentTime: () => s.time, getDuration: () => s.dur, isPaused: () => s.paused, getVolume: () => s.vol, isMuted: () => s.muted,
    seek: (ms) => { s.time = ms; log.push(['seek', ms]); }, play: () => { s.paused = false; log.push('play'); },
    pause: () => { s.paused = true; log.push('pause'); }, setVolume: (v) => { s.vol = v; log.push(['vol', v]); },
    setMuted: (m) => { s.muted = m; log.push(['mute', m]); },
  };
  return { p, s, log };
}
function fakeNetflix(players) { // players: {id: player}
  return { appContext: { state: { playerApp: { getAPI: () => ({ videoPlayer: {
    getAllPlayerSessionIds: () => Object.keys(players), getVideoPlayerBySessionId: (id) => players[id],
  } }) } } } };
}

test('main: seekTo/seekBy call player.seek in milliseconds and clamp', () => {
  const a = fakePlayer();
  const { call } = mainEnv(fakeNetflix({ s1: a.p }));
  assert.equal(call('seekTo', [90]).result, 90000);
  assert.deepEqual(a.log.at(-1), ['seek', 90000]);
  call('seekBy', [10]); assert.deepEqual(a.log.at(-1), ['seek', 100000]);
  call('seekBy', [-1000]); assert.deepEqual(a.log.at(-1), ['seek', 0]);
  call('seekBy', [100000]); assert.deepEqual(a.log.at(-1), ['seek', 200000]);
  assert.equal(call('seekTo', ['x']).ok, false);
});

test('main: session choice prefers the playing player, else the last one', () => {
  const paused = fakePlayer({ paused: true }); const playing = fakePlayer(); const paused2 = fakePlayer({ paused: true });
  const a = mainEnv(fakeNetflix({ a: playing.p, b: paused.p, c: paused2.p }));
  a.call('seekTo', [5]);
  assert.equal(playing.log.length, 1); assert.equal(paused.log.length + paused2.log.length, 0);
  const b = mainEnv(fakeNetflix({ a: paused.p, c: paused2.p }));
  b.call('play'); assert.deepEqual(paused2.log, ['play']); assert.deepEqual(paused.log, []);
  // a session id with no player object is skipped
  const c = mainEnv(fakeNetflix({ gone: undefined, ok: playing.p }));
  assert.equal(c.call('pause').ok, true);
});

test('main: transport, volume and mute use the player API', () => {
  const a = fakePlayer();
  const { call } = mainEnv(fakeNetflix({ s: a.p }));
  assert.equal(call('toggle').result, false); assert.equal(a.s.paused, true);
  assert.equal(call('toggle').result, true); assert.equal(a.s.paused, false);
  assert.equal(call('volumeBy', [0.5]).result, 1);
  a.s.muted = true; call('volumeSet', [0.3]); assert.equal(a.s.vol, 0.3); assert.equal(a.s.muted, false);
  assert.equal(call('muteToggle').result, true);
  assert.deepEqual(j(call('snapshot').result), { timeMs: 50000, durationMs: 200000, paused: false, volume: 0.3, muted: true });
});

test('main: missing API or methods give errors, never throws', () => {
  assert.equal(mainEnv(undefined).call('play').error, 'no_api');
  assert.equal(mainEnv({ appContext: { state: { playerApp: { getAPI: () => ({ videoPlayer: {} }) } } } }).call('play').error, 'no_sessions_api');
  assert.equal(mainEnv(fakeNetflix({})).call('play').error, 'no_session');
  const noSeek = fakePlayer(); delete noSeek.p.seek;
  assert.equal(mainEnv(fakeNetflix({ a: noSeek.p })).call('seekTo', [5]).error, 'no_seek');
  const throwing = fakePlayer(); throwing.p.seek = () => { throw new Error('boom'); };
  assert.equal(mainEnv(fakeNetflix({ a: throwing.p })).call('seekTo', [5]).ok, false);
});

// ---------- adapter (isolated world) ----------
const rect = (w, h) => ({ width: w, height: h, left: 10, top: 10 });
function fakeBtn(over = {}) {
  const b = { isConnected: true, clicks: 0, events: [], textContent: '', getAttribute: () => null,
    getBoundingClientRect: () => rect(80, 30), click() { b.clicks++; if (b.onClick) b.onClick(); },
    dispatchEvent(e) { b.events.push(e.type); return true; }, ...over };
  return b;
}
function fakeVideo(over = {}) {
  const v = { paused: false, ended: false, currentTime: 50, duration: 200, volume: 0.5, muted: false, playbackRate: 1,
    readyState: 4, videoWidth: 1280, videoHeight: 720, title: '', getAttribute: () => null,
    getBoundingClientRect: () => rect(1280, 720), isConnected: true, ...over };
  Object.defineProperty(v, 'currentTime', { get: () => v._t ?? 50, set: () => { v.timeWrites = (v.timeWrites || 0) + 1; throw new Error('M7375'); }, configurable: true });
  return v;
}
function adapterEnv({ table = {}, video = fakeVideo(), bridgeReply, pathname = '/watch/80100172', docTitle = 'Stranger Things - Netflix' } = {}) {
  const docListeners = {};
  class CE { constructor(type, init) { this.type = type; this.detail = init && init.detail; } }
  class ME { constructor(type, init) { this.type = type; Object.assign(this, init); } }
  const doc = {
    title: docTitle, fullscreenElement: null, body: null,
    querySelector: (s) => (table[s] || [])[0] || null,
    querySelectorAll: (s) => (s === 'video, audio' ? (video ? [video] : []) : (table[s] || [])),
    addEventListener: (t, f) => { (docListeners[t] ??= []).push(f); },
    dispatchEvent(e) { (docListeners[e.type] || []).forEach((f) => f(e)); return true; },
  };
  const ctx = {
    console, Date, Math, JSON, Object, Set, Map, Promise, Number, String, Array, Infinity, NaN, RegExp,
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, CustomEvent: CE, MouseEvent: ME,
    innerWidth: 1280, innerHeight: 720, navigator: {}, location: { hostname: 'www.netflix.com', pathname },
    document: doc,
    chrome: { runtime: { id: 'ext', lastError: undefined, sendMessage: (m, cb) => { cb?.(); }, onMessage: { addListener() {} } } },
  };
  // The fake MAIN world: answers __pr_req on the same document (bridgeReply returning null = never answers).
  const reqLog = [];
  const origDispatch = doc.dispatchEvent;
  doc.dispatchEvent = (e) => {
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
  // Capture the adapter object handed to PR.media.registerAdapter.
  const media = src('content/media-generic.js').replace('registerAdapter(a) {', 'registerAdapter(a) { globalThis.__adapter = a;');
  vm.runInContext(src('content/core.js'), ctx, { filename: 'core.js' });
  vm.runInContext(media, ctx, { filename: 'media-generic.js' });
  vm.runInContext(src('content/adapters/netflix.js'), ctx, { filename: 'netflix.js' });
  return { ctx, PR: ctx.PR, doc, video, reqLog, table, adapter: ctx.__adapter, actions: ctx.__adapter.actions };
}

test('selectors: dated constant covers intro, recap, preplay and next-episode buttons', () => {
  const e = adapterEnv();
  const S = e.PR.netflix.SELECTORS;
  assert.deepEqual(j(S.skip.map((x) => x.sel)), ['[data-uia="player-skip-intro"]', '[data-uia="player-skip-recap"]', '[data-uia="player-skip-preplay"]']);
  assert.ok(S.next.includes('[data-uia="next-episode-seamless-button"]'));
  assert.ok(S.next.includes('[data-uia="next-episode-seamless-button-draining"]'));
  assert.match(readFileSync(new URL('../../extension/content/adapters/netflix.js', import.meta.url), 'utf8'), /2026-12-06/);
});

test('state: skip intro visible -> canSkipAd with kind; next button -> canNext; title from UI then document', () => {
  const e = adapterEnv({ table: {
    '[data-uia="player-skip-intro"]': [fakeBtn()],
    '[data-uia="next-episode-seamless-button"]': [fakeBtn({ getBoundingClientRect: () => rect(0, 0) })],
    '[data-uia="video-title"]': [fakeBtn({ textContent: ' Stranger Things  S1:E2 ' })],
  } });
  let st = e.PR.netflix.getState();
  assert.deepEqual(j(st), { canNext: false, canPrev: false, canSkipAd: true, adPlaying: false, skipKind: 'intro', title: 'Stranger Things S1:E2', artist: 'Netflix' });
  e.table['[data-uia="next-episode-seamless-button-draining"]'] = [fakeBtn()];
  delete e.table['[data-uia="player-skip-intro"]'];
  delete e.table['[data-uia="video-title"]'];
  st = e.PR.netflix.getState();
  assert.equal(st.canNext, true); assert.equal(st.canSkipAd, false); assert.equal(st.skipKind, undefined);
  assert.equal(st.title, 'Stranger Things S1:E2'); // remembered while the player UI is hidden
  const fresh = adapterEnv();
  assert.equal(fresh.PR.netflix.getState().title, 'Stranger Things'); // document.title minus " - Netflix"
});

test('skip: clicks the visible button, info names what was skipped; recap and preplay too', async () => {
  for (const [uia, kind] of [['player-skip-intro', 'intro'], ['player-skip-recap', 'recap'], ['player-skip-preplay', 'preplay']]) {
    const b = fakeBtn();
    const e = adapterEnv({ table: { [`[data-uia="${uia}"]`]: [b] } });
    b.onClick = () => { delete e.table[`[data-uia="${uia}"]`]; };
    const r = await e.PR.netflix.skipAd({ wait: async () => {} });
    assert.deepEqual(j(r), { ok: true, info: kind });
    assert.equal(b.clicks, 1);
  }
  const none = adapterEnv();
  assert.deepEqual(j(await none.PR.netflix.skipAd({ wait: async () => {} })), { ok: false, error: 'unsupported', info: 'no_skip' });
  const stuck = fakeBtn();
  const s = adapterEnv({ table: { '[data-uia="player-skip-intro"]': [stuck] } });
  assert.deepEqual(j(await s.PR.netflix.skipAd({ wait: async () => {} })), { ok: false, error: 'unsupported', info: 'click_ignored', point: { x: 50, y: 25 } });
  assert.ok(stuck.events.includes('mousedown'));
});

test('next episode: clicks Netflix next button, unsupported when absent', async () => {
  const b = fakeBtn();
  const e = adapterEnv({ table: { '[data-uia="next-episode-seamless-button"]': [b] } });
  b.onClick = () => { delete e.table['[data-uia="next-episode-seamless-button"]']; };
  assert.deepEqual(j(await e.PR.netflix.nextEpisode({ wait: async () => {} })), { ok: true });
  assert.equal((await adapterEnv().PR.netflix.nextEpisode({ wait: async () => {} })).error, 'unsupported');
});

test('seek goes through the nf bridge in seconds and never touches video time', async () => {
  const e = adapterEnv();
  assert.deepEqual(j(await e.actions.seekBy({ seconds: 10 })), { ok: true });
  assert.deepEqual(j(await e.actions.seekTo({ seconds: 120 })), { ok: true });
  assert.deepEqual(e.reqLog.map((r) => [r.ns, r.method, r.args]), [['nf', 'seekBy', [10]], ['nf', 'seekTo', [120]]]);
  assert.equal(e.video.timeWrites || 0, 0);
});

test('fallback: bridge missing -> play/volume use generic video (info fallback); seek is unsupported, no time write', async () => {
  const e = adapterEnv({ bridgeReply: () => null }); // MAIN world never answers
  // shorten the 500ms timeout path by using real timers; acceptable (few hundred ms)
  const v = e.video;
  v.paused = true; v.play = async () => { v.paused = false; };
  assert.deepEqual(j(await e.actions.play({}, v)), { ok: true, info: 'fallback' });
  assert.deepEqual(j(await e.actions.volumeSet({ value: 0.2 }, v)), { ok: true, info: 'fallback' });
  assert.equal(v.volume, 0.2);
  const s = await e.actions.seekTo({ seconds: 30 }, v);
  assert.deepEqual(j(s), { ok: false, error: 'main_unavailable', info: 'main_unavailable' });
  const s2 = await e.actions.seekBy({ seconds: 10 }, v);
  assert.equal(s2.ok, false);
  assert.equal(v.timeWrites || 0, 0);
  const err = adapterEnv({ bridgeReply: () => ({ ok: false, error: 'no_api' }) });
  assert.deepEqual(j(await err.actions.seekBy({ seconds: 5 }, err.video)), { ok: false, error: 'unsupported', info: 'no_api' });
  assert.equal(err.video.timeWrites || 0, 0);
});

test('rate: set on the video; re-applied after Netflix resets it; unsupported when it never sticks', async () => {
  const e = adapterEnv();
  const v = e.video;
  assert.deepEqual(j(await e.actions.rateSet({ rate: 1.5 }, v)), { ok: true });
  assert.equal(v.playbackRate, 1.5);
  assert.deepEqual(j(await e.actions.rateBy({ dir: 1 }, v)), { ok: true });
  assert.equal(v.playbackRate, 1.75);
  // Netflix resets once -> ratechange handler restores
  v.playbackRate = 1; e.doc.dispatchEvent({ type: 'ratechange', target: v });
  assert.equal(v.playbackRate, 1.75);
  // Netflix keeps resetting -> unsupported
  let stubborn = false;
  Object.defineProperty(v, 'playbackRate', { get: () => 1, set: () => { stubborn = true; }, configurable: true });
  const r = await e.actions.rateSet({ rate: 1.25 }, v);
  assert.deepEqual(j(r), { ok: false, error: 'unsupported', info: 'rate_reset' });
  assert.ok(stubborn);
});

test('adapter matches only /watch pages on netflix.com; prev is unsupported', async () => {
  const w = adapterEnv({ pathname: '/watch/123' });
  assert.equal(w.adapter.match(), true);
  assert.equal(adapterEnv({ pathname: '/browse' }).adapter.match(), false);
  assert.equal((await w.actions.prev()).ok, false);
});
