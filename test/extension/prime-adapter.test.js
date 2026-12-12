// Prime Video adapter tests with a fake DOM in node:vm.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const src = (f) => readFileSync(new URL(`../../extension/${f}`, import.meta.url), 'utf8');
const j = (x) => JSON.parse(JSON.stringify(x));
const rect = (w, h) => ({ width: w, height: h, left: 10, top: 10, right: 10 + w, bottom: 10 + h });

function btn(text = '', over = {}) {
  const b = { isConnected: true, clicks: 0, events: [], textContent: text, getAttribute: () => null,
    getBoundingClientRect: () => rect(80, 30), click() { b.clicks++; if (b.onClick) b.onClick(); },
    dispatchEvent(e) { b.events.push(e.type); return true; }, ...over };
  return b;
}
function video(over = {}) {
  const v = { paused: true, ended: false, readyState: 4, src: 'blob:x', currentSrc: 'blob:x', currentTime: 10, duration: 600,
    playbackRate: 1, volume: 1, muted: false, isConnected: true, getBoundingClientRect: () => rect(1280, 720),
    getAttribute: () => null, matches: () => false, closest: () => null,
    play() { v.paused = false; return Promise.resolve(); }, pause() { v.paused = true; }, ...over };
  return v;
}

function env({ table = {}, videos, host = 'www.primevideo.com', pathname = '/detail/x', title = 'Prime Video: Foo' } = {}) {
  const all = videos || Object.values(table).flat().filter((e) => e && 'readyState' in e);
  const ctx = {
    console, Date, Math, JSON, Object, Set, Map, Promise, Number, String, Array, Infinity, NaN, RegExp,
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    innerWidth: 1280, innerHeight: 720, navigator: {}, location: { hostname: host, pathname },
    document: { title, fullscreenElement: null, addEventListener() {},
      querySelector: (s) => (table[s] || [])[0] || null,
      querySelectorAll: (s) => (s === 'video, audio' ? all : table[s] || []) },
    chrome: { runtime: { id: 'ext', lastError: undefined, sendMessage: (m, cb) => cb?.(), onMessage: { addListener() {} } } },
  };
  ctx.MouseEvent = class { constructor(type) { this.type = type; } };
  ctx.self = ctx; ctx.top = ctx;
  vm.createContext(ctx);
  for (const f of ['content/core.js', 'content/media-generic.js', 'content/adapters/prime.js']) vm.runInContext(src(f), ctx, { filename: f });
  return { ctx, PR: ctx.PR, P: ctx.PR.prime };
}

test('main video: container video chosen among several; previews and ads ignored', () => {
  const preview = video({ currentSrc: '', src: '', readyState: 0, getBoundingClientRect: () => rect(300, 170) });
  const ad = video({ closest: (s) => (s === '[class*="adVideo"]' ? {} : null) });
  const hiddenMain = video({ readyState: 0, currentSrc: '', src: '', getBoundingClientRect: () => rect(0, 0) });
  const main = video({ paused: false });
  const e = env({ table: { '.webPlayerSDKContainer video': [hiddenMain, ad, main], 'div[id^="dv-web-player"] video': [main] }, videos: [preview, hiddenMain, ad, main] });
  assert.equal(e.P.mainVideo(), main);
  const noContainer = env({ table: {}, videos: [preview] });
  assert.equal(noContainer.P.mainVideo(), null);
});

test('state: reports main video fields, title from overlay or document.title', () => {
  const main = video({ paused: false, currentTime: 42.34, duration: 1000 });
  const t = { '.webPlayerSDKContainer video': [main], '.atvwebplayersdk-title-text': [btn('Show')], '.atvwebplayersdk-subtitle-text': [btn('S1 E2')] };
  const e = env({ table: t, videos: [main] });
  const s = e.P.getState();
  assert.equal(s.title, 'Show'); assert.equal(s.artist, 'S1 E2');
  assert.equal(s.currentTime, 42.3); assert.equal(s.playing, true); assert.equal(s.adShowing, false);
  const e2 = env({ table: { '.webPlayerSDKContainer video': [main] }, videos: [main] });
  assert.equal(e2.P.getState().title, 'Foo');
});

test('ad detection: indicator or skip button; adSkipIn only from a readable skip countdown', () => {
  const none = env();
  assert.equal(none.P.adState().adShowing, false);
  const timer = env({ table: { '.atvwebplayersdk-ad-timer': [btn('Ad 0:15')] } });
  assert.equal(timer.P.adState().adShowing, true);
  assert.equal(timer.P.getState().adSkipIn, undefined);
  assert.equal(timer.P.getState().canSkipAd, false);
  const cd = env({ table: { '[class*="adtimeindicator"]': [btn('Ad')], '.atvwebplayersdk-adskipcountdown': [btn('Skip in 5')] } });
  assert.equal(cd.P.getState().adSkipIn, 5);
  const hidden = env({ table: { '.adSkipButton': [btn('Skip', { getBoundingClientRect: () => rect(0, 0) })] } });
  assert.equal(hidden.P.adState().adShowing, false);
  const skip = env({ table: { '.adSkipButton': [btn('Skip')] } });
  assert.equal(skip.P.getState().canSkipAd, true);
  assert.equal(skip.P.getState().adSkipIn, undefined);
});

test('skip ad: clicks Prime skip button; not_skippable_yet otherwise; never without an ad', async () => {
  const b = btn('Skip', { onClick() { b.isConnected = false; } });
  const e = env({ table: { '.adSkipButton': [b] } });
  assert.deepEqual(j(await e.P.skipAd({ wait: async () => {} })), { ok: true });
  assert.equal(b.clicks, 1);
  const ignored = btn('Skip');
  const e2 = env({ table: { '.adSkipButton': [ignored] } });
  assert.deepEqual(j(await e2.P.skipAd({ wait: async () => {} })), { ok: false, error: 'unsupported', info: 'click_ignored', point: { x: 50, y: 25 } });
  assert.ok(ignored.events.includes('click'));
  const wait = env({ table: { '.atvwebplayersdk-ad-timer': [btn('Ad 0:15')], '[class*="adSkipCountdown"]': [btn('Skip in 7')] } });
  assert.deepEqual(j(await wait.P.skipAd()), { ok: false, error: 'not_skippable_yet', info: '7' });
  const unk = env({ table: { '.atvwebplayersdk-ad-timer': [btn('Ad 0:15')] } });
  assert.deepEqual(j(await unk.P.skipAd()), { ok: false, error: 'not_skippable_yet' });
  const intro = btn('Skip Intro');
  const stray = env({ table: {} });
  assert.deepEqual(j(await stray.P.skipAd()), { ok: false, error: 'unsupported', info: 'no_ad' });
  assert.equal(intro.clicks, 0);
});

test('skip intro: skipAd maps to the intro button when no ad; canSkipAd enabled; ad takes precedence', async () => {
  const intro = btn('Skip Intro', { onClick() { intro.isConnected = false; } });
  const e = env({ table: { '.atvwebplayersdk-skipelement-button': [intro] } });
  assert.equal(e.P.getState().canSkipAd, true);
  assert.deepEqual(j(await e.P.skipAd({ wait: async () => {} })), { ok: true, info: 'skip_intro' });
  assert.equal(intro.clicks, 1);
  const i2 = btn('Skip');
  const both = env({ table: { '[class*="skipelement"]': [i2], '.atvwebplayersdk-ad-timer': [btn('Ad')] } });
  assert.equal(both.P.getState().canSkipAd, false); // intro button during an ad is not an ad skip
  assert.equal((await both.P.skipAd()).error, 'not_skippable_yet');
  assert.equal(i2.clicks, 0);
});

test('next episode: canNext from next-up card; click on request; blocked during ad', async () => {
  const n = btn('Next');
  const e = env({ table: { '.atvwebplayersdk-nextupcard-button': [n] } });
  assert.equal(e.P.getState().canNext, true);
  assert.deepEqual(j(e.P.next()), { ok: true });
  assert.equal(n.clicks, 1);
  const none = env();
  assert.equal(none.P.getState().canNext, false);
  assert.deepEqual(j(none.P.next()), { ok: false, error: 'unsupported', info: 'no_target' });
  const ad = env({ table: { '[class*="nextupcard"] button': [btn()], '.atvwebplayersdk-ad-timer': [btn('Ad')] } });
  assert.equal(ad.P.getState().canNext, false);
  assert.equal(ad.P.next().info, 'ad_showing');
});

test('actions: seek on main video, blocked during ad, fallback to generic element when no player', async () => {
  const main = video({ paused: false, currentTime: 100 });
  const e = env({ table: { '.webPlayerSDKContainer video': [main] }, videos: [main] });
  const call = actionRunner(e);
  assert.deepEqual(await call('seekBy', { seconds: 10 }), { ok: true });
  assert.equal(main.currentTime, 110);
  await call('pause');
  assert.equal(main.paused, true);
  assert.equal((await call('prev')).error, 'unsupported');

  const m2 = video({ currentTime: 5 });
  const ad = env({ table: { '.webPlayerSDKContainer video': [m2], '.atvwebplayersdk-ad-timer': [btn('Ad')] }, videos: [m2] });
  assert.deepEqual(await actionRunner(ad)('seekTo', { seconds: 300 }), { ok: false, error: 'unsupported', info: 'ad_showing' });
  assert.equal(m2.currentTime, 5);

  const lone = video({ paused: true });
  const fb = env({ table: {}, videos: [lone] });
  assert.deepEqual(await actionRunner(fb)('muteToggle'), { ok: true, info: 'fallback' });
  assert.equal(lone.muted, true);
  const nothing = env({ table: {}, videos: [] });
  assert.equal((await actionRunner(nothing)('muteToggle')).error, 'no_media');
});

test('adapter matching: primevideo.com and amazon.com/gp/video only; site id prime', () => {
  assert.equal(env().P.hostOk(), true);
  assert.equal(env({ host: 'www.amazon.com', pathname: '/gp/video/detail/B0' }).P.hostOk(), true);
  assert.equal(env({ host: 'www.amazon.com', pathname: '/dp/B0' }).P.hostOk(), false);
  assert.equal(env({ host: 'example.com' }).P.hostOk(), false);
  const main = video();
  const s = env({ table: { '.webPlayerSDKContainer video': [main] }, videos: [main] }).PR;
  assert.equal(s.media.best().el, main);
});

// Drive the registered media handler through core.js's runtime message listener.
function actionRunner(e) {
  return async (name, args = {}) => {
    const out = await e.PR.dispatch(`media.${name}`, args);
    return j(out);
  };
}
