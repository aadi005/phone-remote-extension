// Prime Video adapter (PLAN 6.5, T13). Isolated world, DOM only (no MAIN bridge). Picks the main content <video> inside
// the web player container (never the browse-page preview tiles), reports ad / skip-intro / next-episode state and
// presses Prime's own visible buttons only when the user asks (PLAN R10: no auto-skip, no blocking, no seeking past ads).
// Anything not handled here falls back to the generic <video> actions (reply info:'fallback' when the generic video is used).
(() => {
  'use strict';
  const PR = globalThis.PR;
  if (!PR || !PR.media || PR.prime) return;
  const doc = globalThis.document;

  // Selectors dated 2026-12-06, written WITHOUT access to the live site: treat every entry as UNVERIFIED.
  // How to verify: open a title on primevideo.com, DevTools > Elements. Player: find the <video> that is playing and note
  // its ancestors. Ad: wait for an ad break, inspect the "Ad 0:15" timer and the Skip button (class names contain
  // "atvwebplayersdk-" / "adSkipButton" / "adtimeindicator"). Intro/next: skip-intro button near the start, Next up
  // card near the end. In the console: PR.prime.adState(), PR.prime.mainVideo() and PR.prime.introButton() should match
  // what is on screen. Update the lists and the date when Prime changes its markup.
  const SELECTORS = {
    playerContainer: ['.webPlayerSDKContainer', '.dv-player-fullscreen', 'div[id^="dv-web-player"]', '.atvwebplayersdk-player-container'],
    video: ['.webPlayerSDKContainer video', '.dv-player-fullscreen video', 'div[id^="dv-web-player"] video', '.atvwebplayersdk-player-container video'],
    adVideo: ['[class*="adVideo"]', '[class*="ad-video"]', '[id*="ad-video"]'], // a <video> inside/matching these is an ad element
    adIndicator: ['.atvwebplayersdk-ad-timer', '[class*="adtimeindicator"]', '[class*="atvwebplayersdk-ad-"]'],
    adSkip: ['.adSkipButton', '[class*="adSkipButton"]', '.atvwebplayersdk-adskip-button', '[class*="atvwebplayersdk-adskip"] button'],
    adSkipCountdown: ['.atvwebplayersdk-adskipcountdown', '[class*="adskipcountdown"]', '[class*="adSkipCountdown"]'], // text like "Skip in 5"
    skipIntro: ['.atvwebplayersdk-skipelement-button', '[class*="skipelement"]', '[class*="skipElement"] button'],
    next: ['.atvwebplayersdk-nextupcard-button', '[class*="nextupcard"] button', '[class*="nextUpCard"] button'],
    title: ['.atvwebplayersdk-title-text', '[class*="atvwebplayersdk-title"]'],
    subtitle: ['.atvwebplayersdk-subtitle-text', '[class*="atvwebplayersdk-subtitle"]'],
  };

  const log = (...a) => { if (PR.debug && PR.log) PR.log('prime', ...a); };
  const ok = (info) => (info === undefined ? { ok: true } : { ok: true, info });
  const fail = (error, info) => (info === undefined ? { ok: false, error } : { ok: false, error, info });

  // ---- DOM helpers (pure given a root; unit-tested with a fake DOM) ----
  function isVisible(el) {
    try {
      if (!el || el.isConnected === false) return false;
      if (el.checkVisibility && !el.checkVisibility({ checkVisibilityCSS: true })) return false;
      if (el.disabled || (el.getAttribute && el.getAttribute('aria-hidden') === 'true')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch { return false; }
  }
  const all = (root, sel) => { try { return Array.from(root.querySelectorAll(sel)); } catch { return []; } };
  function firstVisible(root, sels) {
    for (const sel of sels) for (const el of all(root, sel)) if (isVisible(el)) { if (PR.debug) log('select', sel, 'hit'); return el; }
    if (PR.debug) log('select', sels[0], 'MISS (+', sels.length - 1, 'alternatives)');
    return null;
  }
  const textOf = (el) => String((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
  const parseSeconds = (text) => { const m = /(\d{1,3})/.exec(String(text || '')); return m ? Number(m[1]) : null; };

  function isAdVideo(v) {
    for (const sel of SELECTORS.adVideo) {
      try {
        if ((v.matches && v.matches(sel)) || (v.closest && v.closest(sel))) return true;
      } catch { /* bad selector */ }
    }
    return false;
  }
  // Main content video: only inside the web player container; ads excluded; prefer loaded, sourced, sized, playing.
  function mainVideo(root = doc) {
    const seen = new Set();
    const cands = [];
    for (const sel of SELECTORS.video) for (const v of all(root, sel)) if (!seen.has(v)) { seen.add(v); cands.push(v); }
    let best = null;
    let bestScore = -1;
    for (const v of cands) {
      if (isAdVideo(v)) continue;
      let sz = { width: 0, height: 0 };
      try { sz = v.getBoundingClientRect(); } catch { /* detached */ }
      const s = (v.readyState > 0 ? 8 : 0) + (v.currentSrc || v.src ? 4 : 0) + (sz.width > 0 && sz.height > 0 ? 2 : 0) + (!v.paused ? 1 : 0);
      if (s > bestScore) { bestScore = s; best = v; }
    }
    return best;
  }

  const adButton = (root = doc) => firstVisible(root, SELECTORS.adSkip);
  const introButton = (root = doc) => firstVisible(root, SELECTORS.skipIntro);
  const nextButton = (root = doc) => firstVisible(root, SELECTORS.next);
  // -> {adShowing, skipButton, canSkipAd, countdown (seconds until skippable, null when unknown)}
  function adState(root = doc) {
    const skipButton = adButton(root);
    const adShowing = !!skipButton || !!firstVisible(root, SELECTORS.adIndicator);
    let countdown = null;
    if (adShowing && !skipButton) {
      const el = firstVisible(root, SELECTORS.adSkipCountdown);
      countdown = el ? parseSeconds(textOf(el)) : null;
    }
    return { adShowing, skipButton, canSkipAd: !!skipButton, countdown };
  }

  function readTitle(root = doc) {
    const t = textOf(firstVisible(root, SELECTORS.title));
    const sub = textOf(firstVisible(root, SELECTORS.subtitle));
    if (t) return { title: t, artist: sub };
    const dt = String((root && root.title) || (doc && doc.title) || '').replace(/^\s*(Amazon\.com|Prime Video)\s*:\s*/i, '').trim();
    return { title: dt, artist: '' };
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
  async function press(btn, check, { wait, settleMs }) {
    btn.click();
    await wait(settleMs);
    if (!(isVisible(btn) && check())) return undefined;
    pressSequence(btn);
    await wait(settleMs);
    if (!(isVisible(btn) && check())) return 'sequence';
    const r = btn.getBoundingClientRect(); // still there: ask the background for a trusted click (top-frame viewport CSS px)
    return { point: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } };
  }
  const pressed = (info, prefix = '') => (info && typeof info === 'object'
    ? { ok: false, error: 'unsupported', info: 'click_ignored', point: info.point }
    : ok(info ? `${prefix}${info}` : (prefix ? prefix.replace(/,$/, '') : undefined)));

  // Skip ad: only Prime's own visible Skip button, only on request. With no ad, a visible Skip intro/recap button.
  async function skipAd({ root = doc, wait = (ms) => new Promise((r) => setTimeout(r, ms)), settleMs = 400 } = {}) {
    const st = adState(root);
    if (st.adShowing) {
      if (!st.skipButton) return fail('not_skippable_yet', st.countdown === null ? undefined : String(st.countdown));
      const info = await press(st.skipButton, () => adButton(root) === st.skipButton, { wait, settleMs });
      return pressed(info);
    }
    const intro = introButton(root);
    if (!intro) return fail('unsupported', 'no_ad');
    const info = await press(intro, () => introButton(root) === intro, { wait, settleMs });
    return pressed(info, 'skip_intro,');
  }

  function next(root = doc) {
    if (adState(root).adShowing) return fail('unsupported', 'ad_showing');
    const btn = nextButton(root);
    if (!btn) return fail('unsupported', 'no_target');
    btn.click();
    return ok();
  }

  function getState(el, root = doc) {
    const ad = adState(root);
    const main = mainVideo(root);
    const canSkipIntro = !ad.adShowing && !!introButton(root);
    const st = {
      canNext: !ad.adShowing && !!nextButton(root),
      canPrev: false,
      canSkipAd: ad.canSkipAd || canSkipIntro,
      adPlaying: ad.adShowing,
      adShowing: ad.adShowing,
    };
    if (ad.adShowing && !ad.canSkipAd && ad.countdown !== null) st.adSkipIn = ad.countdown;
    const { title, artist } = readTitle(root);
    if (title) { st.title = title.slice(0, 160); st.artist = artist.slice(0, 100); }
    if (main) { // report the main player, not whatever the generic scorer happened to pick
      const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : 0);
      Object.assign(st, {
        playing: !main.paused && !main.ended,
        currentTime: r1(main.currentTime),
        duration: r1(main.duration),
        live: main.duration === Infinity,
        rate: Math.round((main.playbackRate || 1) * 100) / 100,
        volume: Math.round((Number.isFinite(main.volume) ? main.volume : 1) * 100) / 100,
        muted: !!main.muted,
      });
    }
    return st;
  }

  // ---- actions: use the main player video; the generic best() element only when the player has none (info:'fallback') ----
  const GENERIC = PR.media.GENERIC;
  const withVideo = (name, { seeks = false } = {}) => async (a, el) => {
    if (seeks && adState().adShowing) return fail('unsupported', 'ad_showing'); // R10: never seek during/past ads
    const main = mainVideo();
    const target = main || el;
    log(name, main ? 'path=ui (player video)' : target ? 'path=generic fallback (no player video)' : 'path=none');
    if (!target) return fail('no_media');
    const out = await GENERIC[name](target, a);
    return !main && out.ok && out.info === undefined ? ok('fallback') : out;
  };
  const actions = {
    toggle: withVideo('toggle'), play: withVideo('play'), pause: withVideo('pause'),
    seekBy: withVideo('seekBy', { seeks: true }), seekTo: withVideo('seekTo', { seeks: true }),
    volumeSet: withVideo('volumeSet'), volumeBy: withVideo('volumeBy'), muteToggle: withVideo('muteToggle'),
    rateBy: withVideo('rateBy'), rateSet: withVideo('rateSet'), fullscreen: withVideo('fullscreen'),
    skipAd: () => skipAd(),
    next: () => next(),
  };

  const hostOk = () => {
    const loc = globalThis.location || {};
    const h = String(loc.hostname || '');
    return /(^|\.)primevideo\.com$/.test(h) || (/(^|\.)amazon\.com$/.test(h) && /^\/gp\/video\//.test(String(loc.pathname || '')));
  };
  PR.media.registerAdapter({ id: 'prime', priority: 10, match: hostOk, getState: (el) => getState(el), actions });
  PR.prime = { SELECTORS, isVisible, mainVideo, adState, introButton, nextButton, readTitle, parseSeconds, skipAd, next, getState, hostOk };
})();
