// YouTube adapter (PLAN 6.4, T11). Isolated world. Player control goes through the MAIN-world bridge (namespace "yt",
// main-world/youtube-main.js) so YouTube's own UI stays in sync; on any bridge failure the generic <video> action runs
// instead (reply info:'fallback'). Skip ad only ever clicks YouTube's own visible Skip button on user request (PLAN R10).
(() => {
  'use strict';
  const PR = globalThis.PR;
  if (!PR || !PR.media || PR.youtube) return;
  const doc = globalThis.document;

  // Verified against YouTube desktop web, 2026-12 (older variants kept; re-verify on the live site when it breaks).
  const SELECTORS = {
    player: '#movie_player',
    adShowingClasses: ['ad-showing', 'ad-interrupting'],
    skip: ['.ytp-skip-ad-button', '.ytp-ad-skip-button', '.ytp-ad-skip-button-modern',
      '.ytp-ad-skip-button-container button', 'button[id^="skip-button"]'],
    countdown: ['.ytp-ad-preview-text', '.ytp-ad-preview-text-modern', '.ytp-preview-ad__text', '.ytp-ad-preview-container', '.ytp-ad-text'],
    adContainer: '.video-ads',
    next: '.ytp-next-button',
    prev: '.ytp-prev-button',
  };
  const BRIDGE_TIMEOUT_MS = 500;
  const log = (...a) => { if (PR.debug && PR.log) PR.log('yt', ...a); };

  const ok = (info) => (info === undefined ? { ok: true } : { ok: true, info });
  const fail = (error, info) => (info === undefined ? { ok: false, error } : { ok: false, error, info });

  // ---- bridge client (isolated world side) ----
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
  PR.bridge = PR.bridge || createBridge;
  const bridge = createBridge();

  // ---- DOM helpers (pure given a root; unit-tested with a fake DOM) ----
  const getPlayer = (root = doc) => {
    const el = root.querySelector(SELECTORS.player);
    if (PR.debug) log('select player', SELECTORS.player, el ? 'hit' : 'MISS');
    return el;
  };
  const isAdShowing = (player) => !!player && SELECTORS.adShowingClasses.some((c) => player.classList.contains(c));
  function isVisible(el) {
    try {
      if (!el || el.isConnected === false) return false;
      if (el.checkVisibility && !el.checkVisibility({ checkVisibilityCSS: true })) return false;
      if (el.disabled || (el.getAttribute && el.getAttribute('aria-hidden') === 'true')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch { return false; }
  }
  // After an SPA navigation to /shorts or the home page the old #movie_player stays in the DOM, hidden. It is the
  // active player only on watch-like pages or while it is actually visible (Shorts then fall to the generic path).
  const WATCH_PATH = /^\/(watch|embed|live)(\/|$)/;
  function playerActive(player) {
    const path = globalThis.location && globalThis.location.pathname;
    if (typeof path !== 'string' || WATCH_PATH.test(path)) return true;
    return isVisible(player);
  }
  function findSkipButton(root) {
    for (const sel of SELECTORS.skip) {
      let list;
      try { list = root.querySelectorAll(sel); } catch { continue; }
      for (const el of list) if (isVisible(el)) { if (PR.debug) log('select skip', sel, 'hit'); return el; }
    }
    if (PR.debug) log('select skip', 'MISS (all', SELECTORS.skip.length, 'selectors)');
    return null;
  }
  // "Skip in 5", "You can skip to video in 5" -> 5; null when unreadable.
  const parseCountdown = (text) => {
    const m = /(\d{1,3})/.exec(String(text || ''));
    return m ? Number(m[1]) : null;
  };
  function readCountdown(root) {
    for (const sel of SELECTORS.countdown) {
      let el;
      try { el = root.querySelector(sel); } catch { continue; }
      if (el && isVisible(el)) { const n = parseCountdown(el.textContent); if (n !== null) return n; }
    }
    return null;
  }
  const buttonVisible = (root, sel) => { try { return isVisible(root.querySelector(sel)); } catch { return false; } };
  // -> {adShowing, skipButton, canSkipAd, countdown}
  function adState(root = doc) {
    const player = getPlayer(root);
    const adShowing = isAdShowing(player);
    const scope = player || root;
    const skipButton = adShowing ? findSkipButton(scope) : null;
    return { adShowing, skipButton, canSkipAd: !!skipButton, countdown: adShowing && !skipButton ? readCountdown(scope) : null };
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

  // Both synthetic attempts were ignored. point = button centre in top-frame viewport CSS px (CDP Input.dispatchMouseEvent space).
  function clickIgnored(btn) {
    const r = btn.getBoundingClientRect();
    return { ok: false, error: 'unsupported', info: 'click_ignored', point: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } };
  }

  // Skip ad: only YouTube's own visible Skip button, only when the user asked. Never seeks, never auto-runs.
  async function skipAd({ root = doc, wait = (ms) => new Promise((r) => setTimeout(r, ms)), settleMs = 400 } = {}) {
    const st = adState(root);
    if (!st.adShowing) return fail('unsupported', 'no_ad');
    if (!st.skipButton) return fail('not_skippable_yet', st.countdown === null ? undefined : String(st.countdown));
    const btn = st.skipButton;
    const stillThere = () => { const a = adState(root); return a.adShowing && a.skipButton === btn && isVisible(btn); };
    btn.click();
    await wait(settleMs);
    if (!stillThere()) return ok();
    pressSequence(btn); // click was ignored (untrusted): try the full pointer/mouse sequence once
    await wait(settleMs);
    if (!stillThere()) return ok('sequence');
    return clickIgnored(btn); // YouTube only honours trusted clicks: the background may retry via chrome.debugger
  }

  // ---- cached snapshot from the player API (state getters must be synchronous) ----
  let snap = null;
  let lastTitle = { title: '', author: '' };
  async function refresh() {
    const r = await bridge.call('yt', 'snapshot');
    if (r.ok && r.result && typeof r.result === 'object') {
      snap = r.result;
      if (!isAdShowing(getPlayer()) && snap.title) lastTitle = { title: snap.title, author: snap.author || '' };
    }
    PR.requestPush();
  }

  function getState() {
    const player = getPlayer();
    const ad = adState();
    const hasNext = (snap && snap.plLength > 0 && snap.plIndex >= 0 && snap.plIndex < snap.plLength - 1) || buttonVisible(player || doc, SELECTORS.next);
    const hasPrev = (snap && snap.plIndex > 0) || buttonVisible(player || doc, SELECTORS.prev);
    const st = { canNext: !!hasNext && !ad.adShowing, canPrev: !!hasPrev && !ad.adShowing, canSkipAd: ad.canSkipAd, adPlaying: ad.adShowing, adShowing: ad.adShowing };
    if (ad.adShowing && !ad.canSkipAd && ad.countdown !== null) st.adSkipIn = ad.countdown;
    if (lastTitle.title) { st.title = lastTitle.title; st.artist = lastTitle.author; }
    return st;
  }

  // ---- actions ----
  const generic = (name, args, el) => (el && PR.media.GENERIC[name] ? PR.media.GENERIC[name](el, args) : null);
  // Player API first; on bridge failure run the generic <video> action and mark info:'fallback'.
  async function viaPlayer(name, method, margs, args, el) {
    const r = await bridge.call('yt', method, margs);
    if (r.ok) { log(name, 'path=bridge'); return ok(); }
    const g = generic(name, args, el);
    log(name, 'bridge failed:', r.error, g ? 'path=generic fallback' : 'path=none');
    if (!g) return fail(r.error === 'main_unavailable' ? 'main_unavailable' : 'unsupported', r.error);
    const out = await g;
    return out.ok ? ok('fallback') : out;
  }
  const noSeekDuringAd = () => (adState().adShowing ? fail('unsupported', 'ad_showing') : null); // R10: no seeking past ads

  async function navigate(dir, el) {
    const sel = dir > 0 ? SELECTORS.next : SELECTORS.prev;
    const inPlaylist = snap && (dir > 0 ? snap.plIndex >= 0 && snap.plIndex < snap.plLength - 1 : snap.plIndex > 0);
    if (inPlaylist) {
      const r = await bridge.call('yt', dir > 0 ? 'next' : 'prev');
      if (r.ok) return ok();
    }
    const btn = (getPlayer() || doc).querySelector(sel);
    log(dir > 0 ? 'next' : 'prev', 'select', sel, btn ? 'hit' : 'MISS');
    if (isVisible(btn)) { btn.click(); return ok(inPlaylist ? 'fallback' : undefined); }
    return fail('unsupported', 'no_target');
  }

  const actions = {
    toggle: (a, el) => viaPlayer('toggle', 'toggle', [], a, el),
    play: (a, el) => viaPlayer('play', 'play', [], a, el),
    pause: (a, el) => viaPlayer('pause', 'pause', [], a, el),
    seekBy: (a, el) => noSeekDuringAd() || viaPlayer('seekBy', 'seekBy', [a.seconds], a, el),
    seekTo: (a, el) => noSeekDuringAd() || viaPlayer('seekTo', 'seekTo', [a.seconds], a, el),
    volumeSet: (a, el) => viaPlayer('volumeSet', 'volumeSet', [a.value], a, el),
    volumeBy: (a, el) => viaPlayer('volumeBy', 'volumeBy', [a.delta], a, el),
    muteToggle: (a, el) => viaPlayer('muteToggle', 'muteToggle', [], a, el),
    rateBy: (a, el) => viaPlayer('rateBy', 'rateStep', [a.dir], a, el),
    rateSet: (a, el) => viaPlayer('rateSet', 'rateSet', [a.rate], a, el),
    skipAd: () => skipAd(),
    next: (a, el) => navigate(1, el),
    prev: (a, el) => navigate(-1, el),
  };

  PR.media.registerAdapter({
    id: 'youtube', priority: 10,
    match: () => /(^|\.)youtube(-nocookie)?\.com$/.test(String(globalThis.location && globalThis.location.hostname)) && !!getPlayer() && playerActive(getPlayer()),
    getState, actions,
  });
  PR.youtube = { SELECTORS, createBridge, isAdShowing, isVisible, findSkipButton, parseCountdown, adState, skipAd, pressSequence, refresh, getState };

  // ---- rebinding + prompt pushes ----
  let observed = { player: null, ads: null };
  let obs = null;
  function bind() {
    const player = getPlayer();
    const ads = player && player.querySelector(SELECTORS.adContainer);
    if (!player || (observed.player === player && observed.ads === ads)) return;
    observed = { player, ads };
    if (obs) obs.disconnect();
    if (typeof globalThis.MutationObserver !== 'function') return;
    obs = new globalThis.MutationObserver(() => PR.requestPush()); // requestPush coalesces/throttles
    obs.observe(player, { attributes: true, attributeFilter: ['class'] });
    if (ads) obs.observe(ads, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
  }
  const onNav = () => { snap = null; lastTitle = { title: '', author: '' }; bind(); refresh(); };
  try {
    doc.addEventListener('yt-navigate-finish', onNav, true);
    doc.addEventListener('yt-page-data-updated', onNav, true);
    ['loadedmetadata', 'play', 'pause'].forEach((t) => doc.addEventListener(t, () => { bind(); refresh(); }, true));
  } catch { /* no document */ }
  bind();
  refresh();
  const tick = setInterval(() => {
    let alive = false;
    try { alive = !!globalThis.chrome.runtime.id; } catch { alive = false; }
    if (!alive) { clearInterval(tick); if (obs) obs.disconnect(); return; }
    bind();
    refresh();
  }, 2500);
})();
