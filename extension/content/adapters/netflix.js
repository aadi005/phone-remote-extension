// Netflix adapter (PLAN 6.4, T12). Isolated world. Seeking and transport go through Netflix's own player API in the MAIN
// world (bridge namespace "nf", main-world/netflix-main.js). HARD RULE: this file must never write the <video> element's
// time property, because that crashes Netflix with error M7375 (acceptance: a grep for a time-property assignment in this
// file and netflix-main.js finds nothing; test/netflix-adapter.test.js enforces it). So there is NO generic fallback for
// seekBy/seekTo: if the bridge fails they report unsupported. Play/pause/volume/mute fall back to the generic <video>
// action (safe; reply info:'fallback').
// Playback rate: set on the <video> element (rate writes are safe). Netflix may reset it, so we re-apply on ratechange
// a few times and then verify after a short wait; if it still did not stick we reply unsupported/rate_reset.
// Skip: Netflix has no skippable ads on most plans, so media.skipAd = click Netflix's own visible "Skip Intro/Recap/
// Preplay" button (info names which). Next episode = Netflix's own next-episode button. Never auto-clicks.
(() => {
  'use strict';
  const PR = globalThis.PR;
  if (!PR || !PR.media || PR.netflix) return;
  const doc = globalThis.document;

  // data-uia hooks, from PLAN notes + community scripts, 2026-12-06. NOT verified on the live site; when one breaks, fix
  // here and re-date. Order = priority for skipAd.
  const SELECTORS = {
    skip: [
      { kind: 'intro', sel: '[data-uia="player-skip-intro"]' },
      { kind: 'recap', sel: '[data-uia="player-skip-recap"]' },
      { kind: 'preplay', sel: '[data-uia="player-skip-preplay"]' },
    ],
    next: ['[data-uia="next-episode-seamless-button"]', '[data-uia="next-episode-seamless-button-draining"]'],
    title: '[data-uia="video-title"]',
  };
  const BRIDGE_TIMEOUT_MS = 500;
  const log = (...a) => { if (PR.debug && PR.log) PR.log('nf', ...a); };
  const RATE_REAPPLY_MAX = 5;
  const RATE_VERIFY_MS = 300;

  const ok = (info) => (info === undefined ? { ok: true } : { ok: true, info });
  const fail = (error, info) => (info === undefined ? { ok: false, error } : { ok: false, error, info });

  // ---- bridge client (same wire protocol as the YouTube adapter) ----
  function createBridge({ document = doc, timeoutMs = BRIDGE_TIMEOUT_MS, setTimer = setTimeout, clearTimer = clearTimeout,
    Event = globalThis.CustomEvent } = {}) {
    const pending = new Map();
    let seq = 0;
    const salt = Math.random().toString(36).slice(2, 10);
    document.addEventListener('__pr_res', (ev) => {
      let res;
      try { res = JSON.parse(ev.detail); } catch { return; }
      const p = res && pending.get(res.id);
      if (!p) return;
      pending.delete(res.id);
      clearTimer(p.timer);
      p.resolve(res.ok ? { ok: true, result: res.result } : { ok: false, error: String(res.error || 'error') });
    });
    return {
      call(ns, method, args = []) {
        return new Promise((resolve) => {
          const id = `${salt}${++seq}`;
          const timer = setTimer(() => { pending.delete(id); resolve({ ok: false, error: 'main_unavailable' }); }, timeoutMs);
          pending.set(id, { resolve, timer });
          try { document.dispatchEvent(new Event('__pr_req', { detail: JSON.stringify({ id, ns, method, args }) })); } catch {
            pending.delete(id); clearTimer(timer); resolve({ ok: false, error: 'main_unavailable' });
          }
        });
      },
    };
  }
  const bridge = createBridge();

  // ---- DOM helpers ----
  function isVisible(el) {
    try {
      if (!el || el.isConnected === false) return false;
      if (el.checkVisibility && !el.checkVisibility({ checkVisibilityCSS: true })) return false;
      if (el.disabled || (el.getAttribute && el.getAttribute('aria-hidden') === 'true')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch { return false; }
  }
  function firstVisible(root, sel) {
    let list;
    try { list = root.querySelectorAll(sel); } catch { return null; }
    for (const el of list) if (isVisible(el)) { if (PR.debug) log('select', sel, 'hit'); return el; }
    if (PR.debug) log('select', sel, 'MISS');
    return null;
  }
  // -> {kind, el} for the first visible skip intro/recap/preplay button, else null.
  function findSkip(root = doc) {
    for (const { kind, sel } of SELECTORS.skip) {
      const el = firstVisible(root, sel);
      if (el) return { kind, el };
    }
    return null;
  }
  function findNext(root = doc) {
    for (const sel of SELECTORS.next) {
      const el = firstVisible(root, sel);
      if (el) return el;
    }
    return null;
  }
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  let lastUiTitle = '';
  // The player UI hides when idle, so remember the last UI title; else use the document title minus " - Netflix".
  function readTitle(root = doc) {
    let t = '';
    try { const el = root.querySelector(SELECTORS.title); t = clean(el && el.textContent); } catch { /* ignore */ }
    if (t) { lastUiTitle = t.slice(0, 160); return lastUiTitle; }
    if (lastUiTitle) return lastUiTitle;
    const d = clean(String((root.title !== undefined ? root.title : doc && doc.title) || '').replace(/\s*[-|]\s*Netflix\s*$/i, ''));
    return d.toLowerCase() === 'netflix' ? '' : d.slice(0, 160);
  }

  // Untrusted-click fallback: full pointer/mouse sequence at the button centre.
  function pressSequence(btn, view = globalThis) {
    const r = btn.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, composed: true, view, button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    const fire = (Ctor, type) => { try { btn.dispatchEvent(new Ctor(type, init)); } catch { /* ignore */ } };
    const P = view.PointerEvent || view.MouseEvent;
    fire(P, 'pointerdown'); fire(view.MouseEvent, 'mousedown');
    fire(P, 'pointerup'); fire(view.MouseEvent, 'mouseup'); fire(view.MouseEvent, 'click');
  }

  function getState() {
    const skip = findSkip();
    const st = { canNext: !!findNext(), canPrev: false, canSkipAd: !!skip, adPlaying: false };
    if (skip) st.skipKind = skip.kind;
    const t = readTitle();
    if (t) { st.title = t; st.artist = 'Netflix'; }
    return st;
  }

  // ---- actions ----
  const generic = (name, args, el) => (el && PR.media.GENERIC[name] ? PR.media.GENERIC[name](el, args) : null);
  // Player API first; on bridge failure run the generic <video> action (only for names that never write the time).
  async function viaPlayer(name, method, margs, args, el) {
    const r = await bridge.call('nf', method, margs);
    if (r.ok) { log(name, 'path=bridge'); return ok(); }
    const g = generic(name, args, el);
    log(name, 'bridge failed:', r.error, g ? 'path=generic fallback' : 'path=none');
    if (!g) return fail(r.error === 'main_unavailable' ? 'main_unavailable' : 'unsupported', r.error);
    const out = await g;
    return out.ok ? ok('fallback') : out;
  }
  // Seeking: player API only. No generic fallback (that would write the video time and crash Netflix, M7375).
  async function seekVia(method, margs) {
    const r = await bridge.call('nf', method, margs);
    log(method, r.ok ? 'path=bridge' : `bridge failed: ${r.error}; no generic seek (would crash Netflix)`);
    return r.ok ? ok() : fail(r.error === 'main_unavailable' ? 'main_unavailable' : 'unsupported', r.error);
  }

  async function skipAd({ root = doc, wait = (ms) => new Promise((r) => setTimeout(r, ms)), settleMs = 400 } = {}) {
    const s = findSkip(root);
    if (!s) return fail('unsupported', 'no_skip');
    s.el.click();
    await wait(settleMs);
    const again = findSkip(root);
    const stuck = () => { const a = findSkip(root); return a && a.el === s.el && isVisible(s.el); };
    if (!(again && again.el === s.el && isVisible(s.el))) return ok(s.kind);
    pressSequence(s.el);
    await wait(settleMs);
    if (!stuck()) return ok(`${s.kind}:sequence`);
    const r = s.el.getBoundingClientRect(); // ignored twice: the background may retry with a trusted click
    return { ok: false, error: 'unsupported', info: 'click_ignored', point: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } };
  }

  async function nextEpisode({ root = doc, wait = (ms) => new Promise((r) => setTimeout(r, ms)), settleMs = 400 } = {}) {
    const b = findNext(root);
    if (!b) return fail('unsupported', 'no_next');
    b.click();
    await wait(settleMs);
    if (findNext(root) === b && isVisible(b)) { pressSequence(b); return ok('sequence'); }
    return ok();
  }

  // Rate: set on <video>, re-apply on ratechange if Netflix resets it (bounded), then verify.
  let desiredRate = null;
  let reapplies = 0;
  const clampRate = (r) => Math.min(16, Math.max(0.0625, r));
  async function setRate(el, rate, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
    if (!el) return fail('no_media');
    desiredRate = clampRate(rate);
    reapplies = 0;
    el.playbackRate = desiredRate;
    await wait(RATE_VERIFY_MS);
    return Math.abs(el.playbackRate - desiredRate) < 1e-6 ? ok() : (desiredRate = null, fail('unsupported', 'rate_reset'));
  }
  try {
    doc.addEventListener('ratechange', (e) => {
      const el = e && e.target;
      if (desiredRate === null || !el || reapplies >= RATE_REAPPLY_MAX) return;
      if (Math.abs(el.playbackRate - desiredRate) > 1e-6) { reapplies++; try { el.playbackRate = desiredRate; } catch { /* ignore */ } }
    }, true);
    doc.addEventListener('loadedmetadata', () => { desiredRate = null; lastUiTitle = ''; }, true); // new title: forget old rate/title
  } catch { /* no document */ }

  const actions = {
    toggle: (a, el) => viaPlayer('toggle', 'toggle', [], a, el),
    play: (a, el) => viaPlayer('play', 'play', [], a, el),
    pause: (a, el) => viaPlayer('pause', 'pause', [], a, el),
    seekBy: (a) => seekVia('seekBy', [a.seconds]),
    seekTo: (a) => seekVia('seekTo', [a.seconds]),
    volumeSet: (a, el) => viaPlayer('volumeSet', 'volumeSet', [a.value], a, el),
    volumeBy: (a, el) => viaPlayer('volumeBy', 'volumeBy', [a.delta], a, el),
    muteToggle: (a, el) => viaPlayer('muteToggle', 'muteToggle', [], a, el),
    rateBy: (a, el) => (el ? setRate(el, PR.media.nextRate(el.playbackRate, a.dir)) : fail('no_media')),
    rateSet: (a, el) => setRate(el, a.rate),
    skipAd: () => skipAd(),
    next: () => nextEpisode(),
    prev: () => fail('unsupported'),
  };

  PR.media.registerAdapter({
    id: 'netflix', priority: 10, noGeneric: ['seekBy', 'seekTo'], // never write currentTime (M7375)
    match: () => /(^|\.)netflix\.com$/.test(String(globalThis.location && globalThis.location.hostname))
      && /^\/watch(\/|$)/.test(String(globalThis.location && globalThis.location.pathname)),
    getState, actions,
  });
  PR.netflix = { SELECTORS, createBridge, isVisible, findSkip, findNext, readTitle, skipAd, nextEpisode, setRate, getState };

  // Prompt pushes when Netflix's skip/next buttons appear (requestPush coalesces).
  try {
    if (typeof globalThis.MutationObserver === 'function' && doc.body) {
      new globalThis.MutationObserver(() => PR.requestPush()).observe(doc.body, { childList: true, subtree: true });
    }
  } catch { /* ignore */ }
})();
