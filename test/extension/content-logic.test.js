// Content-script logic (core.js + media-generic.js) executed in node:vm with a fake DOM / chrome.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { RATE_STEPS, ERRORS, nextRate } from '../../shared/protocol.js';

const src = (f) => readFileSync(new URL(`../../extension/content/${f}`, import.meta.url), 'utf8');
const j = (x) => JSON.parse(JSON.stringify(x)); // strip the foreign realm

function fakeEl(over = {}) {
  const el = {
    paused: true, ended: false, readyState: 4, volume: 1, muted: false, playbackRate: 1, currentTime: 10, duration: 100,
    title: '', style: { cssText: '' }, shadowRoot: null, isConnected: true,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 640, bottom: 360 }),
    play() { el.paused = false; return over.playReject ? Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })) : Promise.resolve(); },
    pause() { el.paused = true; },
    ...over,
  };
  return el;
}

function makeEnv(elements = []) {
  const sent = [];
  const listeners = [];
  const docL = {};
  const ctx = {
    console, Date, Math, JSON, Object, Set, Map, Promise, Number, String, Array, Infinity, NaN,
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    innerWidth: 1280, innerHeight: 720,
    navigator: {},
    document: {
      title: 'Page title', fullscreenElement: null,
      querySelectorAll: (sel) => (sel === '*' ? elements : elements.filter((e) => e.tag !== 'div')),
      addEventListener: (t, f) => { (docL[t] ??= []).push(f); },
    },
    chrome: {
      runtime: {
        id: 'ext', lastError: undefined,
        sendMessage: (m, cb) => { sent.push(m); cb?.(); },
        onMessage: { addListener: (f) => listeners.push(f) },
      },
    },
  };
  ctx.self = ctx; ctx.top = ctx;
  vm.createContext(ctx);
  const load = (f) => vm.runInContext(src(f), ctx, { filename: f });
  load('core.js');
  load('media-generic.js');
  return { ctx, PR: ctx.PR, sent, listeners, docL, load, elements };
}
const tick = () => new Promise((r) => setImmediate(r));

test('core: load guard is idempotent and keeps registrations', async () => {
  const e = makeEnv();
  const PR1 = e.PR;
  e.PR.register('scroll', () => ({ ok: true, info: 'mine' }));
  e.load('core.js');
  e.load('media-generic.js');
  assert.equal(e.ctx.PR, PR1);
  assert.equal(e.listeners.length, 1);
  assert.deepEqual(j(await e.PR.dispatch('scroll.by', {})), { ok: true, info: 'mine' });
});

test('core: register/dispatch contract', async () => {
  const { PR } = makeEnv();
  PR.register('key.*', (a, args, ctx) => ({ ok: true, info: `${a}:${args.x}:${ctx.frameIsTop}` }));
  PR.register('key.special', () => ({ ok: false, error: 'no_focused_field' }));
  assert.equal((await PR.dispatch('key.text', { x: 1 })).info, 'key.text:1:true');
  assert.deepEqual(j(await PR.dispatch('key.special', {})), { ok: false, error: 'no_focused_field' }); // longest prefix
  PR.register('boom', () => { throw new Error('bad'); });
  PR.register('rej', () => Promise.reject(new Error('later')));
  PR.register('odd', () => ({ ok: false, error: 'weird' }));
  PR.register('junk', () => 42);
  assert.deepEqual(j(await PR.dispatch('boom.x', {})), { ok: false, error: 'unsupported', info: 'bad' });
  assert.deepEqual(j(await PR.dispatch('rej.x', {})), { ok: false, error: 'unsupported', info: 'later' });
  assert.deepEqual(j(await PR.dispatch('odd.x', {})), { ok: false, error: 'unsupported', info: 'weird' });
  assert.equal((await PR.dispatch('junk.x', {})).ok, false);
  assert.equal((await PR.dispatch('nothing.x', {})).error, 'unsupported');
  assert.equal((await PR.dispatch(5, {})).error, 'unsupported');
  PR.register('quiet', () => PR.SKIP);
  assert.equal(PR.dispatch('quiet.x', {}), PR.SKIP); // synchronous sentinel
  assert.equal(PR.register('', () => 1), false);
});

test('core: onMessage handles ping/getState/cmd, ignores foreigners, SKIP stays silent', async () => {
  const e = makeEnv();
  const { PR } = e;
  PR.register('quiet', () => PR.SKIP);
  PR.register('t', () => ({ ok: true }));
  const call = (msg, sender = { id: 'ext' }) => {
    const replies = [];
    const ret = PR.onMessage(msg, sender, (r) => replies.push(j(r)));
    return { ret, replies };
  };
  assert.deepEqual(call({ pr: 'ping' }).replies, [{ ok: true, top: true }]);
  assert.equal(call({ pr: 'getState' }).replies[0].state.hasMedia, false);
  assert.deepEqual(call({ pr: 'cmd', action: 't.a' }, { id: 'evil' }), { ret: false, replies: [] });
  assert.deepEqual(call(null), { ret: false, replies: [] });
  const q = call({ pr: 'cmd', action: 'quiet.a' });
  assert.deepEqual(q, { ret: false, replies: [] });
  const c = call({ pr: 'cmd', action: 't.a' });
  assert.equal(c.ret, true);
  await tick();
  assert.deepEqual(c.replies, [{ ok: true }]);
});

test('diffState: major vs time vs nothing', () => {
  const { PR } = makeEnv();
  const a = { playing: true, currentTime: 10, volume: 1 };
  assert.equal(PR.diffState(null, a), 'major');
  assert.equal(PR.diffState(a, { ...a, currentTime: 10.4 }), null);
  assert.equal(PR.diffState(a, { ...a, currentTime: 11 }), 'time');
  assert.equal(PR.diffState(a, { ...a, volume: 0.9 }), 'major');
  assert.equal(PR.diffState(a, { ...a, extra: 1 }), 'major');
  const p = { playing: false, currentTime: 10 };
  assert.equal(PR.diffState(p, { ...p, currentTime: 10.3 }), 'time'); // paused: seeks of 0.25 s count
});

test('pusher: coalesces bursts, throttles to minGap, skips unchanged state', () => {
  const { PR } = makeEnv();
  let t = 0; const timers = []; const out = []; let state = { n: 1, currentTime: 0 };
  const p = PR.createPusher({
    collect: () => state, send: (s) => out.push(s.n), baseline: { n: 1, currentTime: 0 },
    now: () => t, setTimer: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimer() {},
  });
  p.request(); p.request(); p.request();
  assert.equal(timers.length, 1); // coalesced
  timers.shift().f();
  assert.deepEqual(out, []); // unchanged vs baseline -> nothing
  state = { n: 2, currentTime: 0 };
  p.request(); timers.shift().f();
  assert.deepEqual(out, [2]);
  t = 100; state = { n: 3, currentTime: 0 };
  p.request();
  assert.equal(timers[0].ms, 150); // 250 ms gap since the last send
  timers.shift().f();
  assert.deepEqual(out, [2, 3]);
});

test('media: scoring prefers playing, then largest visible area, then audible/ready', () => {
  const { PR } = makeEnv();
  const M = PR.media;
  const big = { playing: false, area: 900000, ready: true, audible: false };
  const small = { playing: true, area: 100, ready: true, audible: true };
  assert.ok(M.score(small) > M.score(big));
  assert.equal(M.pickBest([big, small]), 1);
  assert.equal(M.pickBest([{ ...big, area: 10 }, big]), 1);
  assert.equal(M.pickBest([{ playing: false, area: 0, ready: false, audible: false }, { playing: false, area: 0, ready: true, audible: false }]), 1);
  assert.equal(M.pickBest([{ playing: false, area: 0, ready: true, audible: false }, { playing: false, area: 0, ready: true, audible: true }]), 1);
  assert.equal(M.pickBest([]), -1);
});

test('media: element selection and state shape', () => {
  const idle = fakeEl({ getBoundingClientRect: () => ({ left: 0, top: 0, right: 1000, bottom: 700 }) });
  const playing = fakeEl({ paused: false, currentTime: 63.27, duration: 600.04, playbackRate: 1.25, volume: 0.8, title: 'Song' });
  const e = makeEnv([idle, playing]);
  assert.equal(e.PR.media.best().el, playing);
  const st = j(e.PR.collectState());
  assert.deepEqual(st, {
    site: 'generic', hasMedia: true, canNext: false, canPrev: false, canSkipAd: false, adPlaying: false,
    title: 'Song', artist: '', playing: true, currentTime: 63.3, duration: 600, live: false, rate: 1.25, volume: 0.8, muted: false,
  });
  assert.deepEqual(j(makeEnv([]).PR.collectState()), { site: 'none', hasMedia: false });
});

test('media: offscreen elements lose to visible ones', () => {
  const hidden = fakeEl({ getBoundingClientRect: () => ({ left: 5000, top: 0, right: 6000, bottom: 500 }) });
  const shown = fakeEl({ getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, bottom: 100 }) });
  assert.equal(makeEnv([hidden, shown]).PR.media.best().el, shown);
});

test('media actions', async () => {
  const el = fakeEl({ paused: false, currentTime: 50, duration: 100 });
  const { PR } = makeEnv([el]);
  const run = async (a, args = {}) => j(await PR.dispatch(`media.${a}`, args));
  assert.deepEqual(await run('seekBy', { seconds: 10 }), { ok: true }); assert.equal(el.currentTime, 60);
  await run('seekBy', { seconds: 1000 }); assert.equal(el.currentTime, 100);
  await run('seekBy', { seconds: -1000 }); assert.equal(el.currentTime, 0);
  await run('seekTo', { seconds: 33 }); assert.equal(el.currentTime, 33);
  await run('pause'); assert.equal(el.paused, true);
  await run('toggle'); assert.equal(el.paused, false);
  await run('toggle'); assert.equal(el.paused, true);
  await run('play'); assert.equal(el.paused, false);
  await run('volumeSet', { value: 0.5 }); assert.equal(el.volume, 0.5);
  await run('volumeBy', { delta: 0.1 }); assert.equal(el.volume, 0.6);
  await run('volumeBy', { delta: -1 }); assert.equal(el.volume, 0);
  el.muted = true; await run('volumeBy', { delta: 0.3 }); assert.equal(el.muted, false);
  await run('muteToggle'); assert.equal(el.muted, true);
  await run('rateBy', { dir: 1 }); assert.equal(el.playbackRate, 1.25);
  await run('rateBy', { dir: -1 }); await run('rateBy', { dir: -1 }); assert.equal(el.playbackRate, 0.75);
  await run('rateSet', { rate: 2 }); assert.equal(el.playbackRate, 2);
  for (const a of ['next', 'prev', 'skipAd']) assert.deepEqual(await run(a), { ok: false, error: 'unsupported' });
  assert.equal((await run('bogus')).error, 'unsupported');
  assert.deepEqual(await run('fullscreen'), { ok: true, info: 'enter' });
  assert.match(el.style.cssText, /position:fixed/);
  assert.deepEqual(await run('fullscreen'), { ok: true, info: 'exit' });
  assert.equal(el.style.cssText, '');
});

test('media actions: live stream seek, autoplay block, no media', async () => {
  const live = fakeEl({ duration: Infinity, currentTime: 5 });
  const e = makeEnv([live]);
  await e.PR.dispatch('media.seekBy', { seconds: 30 });
  assert.equal(live.currentTime, 35);
  const blocked = fakeEl({ playReject: true });
  assert.deepEqual(j(await makeEnv([blocked]).PR.dispatch('media.play', {})), { ok: false, error: 'autoplay_blocked', info: 'NotAllowedError' });
  assert.deepEqual(j(await makeEnv([]).PR.dispatch('media.toggle', {})), { ok: false, error: 'no_media' });
});

test('media: adapters override actions and state, fall back to generic otherwise', async () => {
  const el = fakeEl({ paused: false });
  const { PR } = makeEnv([el]);
  PR.media.registerAdapter({ id: 'fake', priority: 5, match: () => true, getState: () => ({ canNext: true }),
    actions: { next: async () => ({ ok: true, info: 'adapter' }) } });
  assert.equal((await PR.dispatch('media.next', {})).info, 'adapter');
  assert.equal((await PR.dispatch('media.pause', {})).ok, true); // generic fallback
  const st = PR.collectState();
  assert.equal(st.site, 'fake'); assert.equal(st.canNext, true);
});

test('media events request a state push; events drive a push to the SW', async () => {
  const el = fakeEl({ paused: false });
  const e = makeEnv([el]);
  await new Promise((r) => setTimeout(r, 30));
  const first = e.sent.filter((m) => m.pr === 'state');
  assert.equal(first.length, 1);
  assert.equal(first[0].state.playing, true);
  el.paused = true;
  e.docL.pause.forEach((f) => f());
  await new Promise((r) => setTimeout(r, 300));
  const all = e.sent.filter((m) => m.pr === 'state');
  assert.equal(all.length, 2);
  assert.equal(all[1].state.playing, false);
});

test('parity with shared/protocol.js', () => {
  const { PR } = makeEnv();
  assert.deepEqual(j(PR.media.RATE_STEPS), [...RATE_STEPS]);
  assert.deepEqual(j(PR.ERRORS), [...ERRORS]);
  for (const c of [0.3, 1, 1.1, 3, 0.1]) for (const d of [1, -1]) assert.equal(PR.media.nextRate(c, d), nextRate(c, d));
});

test('media: a muted looping video ranks below the real (paused) player; the last controlled element sticks', async () => {
  const M0 = makeEnv().PR.media;
  const hero = { playing: true, area: 900000, ready: true, audible: false, loop: true, muted: true, volume: 1 };
  const real = { playing: false, area: 200000, ready: true, audible: false, loop: false, muted: false, volume: 1 };
  assert.equal(M0.pickBest([hero, real]), 1);
  assert.equal(M0.pickBest([hero, { ...real, area: 0, ready: false }]), 1);
  assert.equal(M0.pickBest([hero]), 0);
  assert.equal(M0.pickBest([{ ...real, playing: true, muted: true }, hero]), 0); // muted but not a loop: still a player

  const heroEl = fakeEl({ paused: false, loop: true, muted: true, getBoundingClientRect: () => ({ left: 0, top: 0, right: 1200, bottom: 700 }) });
  const player = fakeEl({ title: 'Real' });
  const e = makeEnv([heroEl, player]);
  assert.equal(e.PR.media.best().el, player);
  assert.equal(j(e.PR.collectState()).ambient, undefined);
  await e.PR.dispatch('media.play', {});
  assert.equal(player.paused, false);
  // remote last drove `player`; it stays the target even after it pauses, while the hero keeps looping
  player.paused = true; heroEl.paused = false;
  assert.equal(e.PR.media.best().el, player);
  // ... but a detached last element is dropped
  player.isConnected = false;
  e.elements.splice(1, 1);
  await new Promise((r) => setTimeout(r, 450)); // candidate cache
  assert.equal(e.PR.media.best().el, heroEl);
  assert.equal(j(e.PR.collectState()).ambient, true);
});

test('media: an ambient element never becomes the sticky target; a non-ambient one displaces it', async () => {
  const rect = () => ({ left: 0, top: 0, right: 1200, bottom: 700 });
  const heroEl = fakeEl({ paused: false, loop: true, muted: true, getBoundingClientRect: rect });
  const e = makeEnv([heroEl]);
  await e.PR.dispatch('media.play', {}); // drives the hero (only candidate)
  const player = fakeEl({ paused: true, title: 'Real', getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100 }) });
  e.elements.push(player);
  await new Promise((r) => setTimeout(r, 450)); // candidate cache
  assert.equal(e.PR.media.best().el, player); // paused real player beats the hero that was last driven
});

test('fullscreen: real fullscreen exits without entering pseudo; a detached pseudo element is treated as enter', async () => {
  const el = fakeEl({ paused: false });
  const e = makeEnv([el]);
  let exited = 0;
  e.ctx.document.exitFullscreen = () => { exited++; return Promise.resolve(); };
  e.ctx.document.fullscreenElement = el;
  assert.deepEqual(j(await e.PR.dispatch('media.fullscreen', {})), { ok: true, info: 'exit' });
  assert.equal(exited, 1);
  assert.equal(el.style.cssText, ''); // no pseudo-fullscreen was applied
  e.ctx.document.fullscreenElement = null;
  assert.deepEqual(j(await e.PR.dispatch('media.fullscreen', {})), { ok: true, info: 'enter' });
  el.isConnected = false; // site removed the element while in pseudo-fullscreen
  const el2 = fakeEl({ paused: false });
  e.elements.splice(0, 1, el2);
  await new Promise((r) => setTimeout(r, 450));
  assert.deepEqual(j(await e.PR.dispatch('media.fullscreen', {})), { ok: true, info: 'enter' });
});

test('generic seek never writes currentTime on netflix.com (any page)', async () => {
  const el = fakeEl({ paused: false, currentTime: 10 });
  const e = makeEnv([el]);
  e.ctx.location = { hostname: 'www.netflix.com' };
  assert.deepEqual(j(await e.PR.dispatch('media.seekBy', { seconds: 10 })), { ok: false, error: 'unsupported', info: 'netflix_no_seek' });
  assert.deepEqual(j(await e.PR.dispatch('media.seekTo', { seconds: 50 })), { ok: false, error: 'unsupported', info: 'netflix_no_seek' });
  assert.equal(el.currentTime, 10);
  e.ctx.location = { hostname: 'example.com' };
  await e.PR.dispatch('media.seekBy', { seconds: 10 });
  assert.equal(el.currentTime, 20);
});
