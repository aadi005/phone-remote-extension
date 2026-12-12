// Spotify Web Player adapter (PLAN 6, T14). Isolated world. Spotify's UI controls are driven first (so its own UI stays in
// sync); the detached media element is reached through the MAIN-world bridge (namespace "media", media-hook-main.js) for
// time/duration and as a fallback. On UI failure the action falls back to the hook, then to generic (info:'fallback').
(() => {
  'use strict';
  const PR = globalThis.PR;
  if (!PR || !PR.media || PR.spotify) return;
  const doc = globalThis.document;

  // Dated 2026-12-06 from public knowledge of the web player, NOT verified on the live site. Spotify rewrites its DOM often.
  // To verify: open open.spotify.com, play a track, DevTools > Elements, Ctrl+F each selector (should match 1 node);
  // run PR.spotify.getState() in the content-script console context. Alternatives are tried in order.
  const SELECTORS = {
    playpause: ['[data-testid="control-button-playpause"]', 'button[aria-label="Play"], button[aria-label="Pause"]'],
    next: ['[data-testid="control-button-skip-forward"]', 'button[aria-label="Next"]'],
    prev: ['[data-testid="control-button-skip-back"]', 'button[aria-label="Previous"]'],
    mute: ['[data-testid="volume-bar-toggle-mute-button"]', 'button[aria-label="Mute"], button[aria-label="Unmute"]'],
    progress: ['[data-testid="playback-progressbar"] input[type=range]', '[data-testid="playback-progressbar"] input'],
    volume: ['[data-testid="volume-bar"] input[type=range]', '[data-testid="volume-bar"] input'],
    position: ['[data-testid="playback-position"]'],
    durationText: ['[data-testid="playback-duration"]'],
    title: ['[data-testid="context-item-info-title"]', '[data-testid="now-playing-widget"] a[href*="/track/"]'],
    artist: ['[data-testid="context-item-info-subtitles"]', '[data-testid="context-item-info-artist"]',
      '[data-testid="now-playing-widget"] a[href*="/artist/"]'],
    widget: ['[data-testid="now-playing-widget"]'],
    ad: ['[data-testid="context-item-info-ad"]', '[data-testid="ad-type-ad-label"]', '[data-testid="now-playing-widget"] [href*="/ad"]'],
  };
  const BRIDGE_TIMEOUT_MS = 500;
  const log = (...a) => { if (PR.debug && PR.log) PR.log('spotify', ...a); };

  const ok = (info) => (info === undefined ? { ok: true } : { ok: true, info });
  const fail = (error, info) => (info === undefined ? { ok: false, error } : { ok: false, error, info });
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // ---- bridge client (reuses youtube.js's factory when loaded first; otherwise this copy) ----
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
  const q = (list, root = doc) => {
    for (const sel of list) {
      try { const el = root.querySelector(sel); if (el) { if (PR.debug) log('select', sel, 'hit'); return el; } } catch { /* bad selector */ }
    }
    if (PR.debug) log('select', list[0], 'MISS (+', list.length - 1, 'alternatives)');
    return null;
  };
  const label = (el) => String((el && el.getAttribute && el.getAttribute('aria-label')) || '').trim().toLowerCase();
  const isDisabled = (el) => !el || !!el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true');
  const text = (list) => { const el = q(list); return el ? String(el.textContent || '').trim() : ''; };
  // "1:23" / "1:02:03" / "-0:45" -> seconds, null when unreadable.
  const parseClock = (s) => {
    const m = /^-?(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
    return m ? Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
  };

  // Playing state from the play/pause button: label "Pause" means playing, "Play" means paused.
  function playingFromUi() {
    const l = label(q(SELECTORS.playpause));
    if (l.startsWith('pause')) return true;
    if (l.startsWith('play')) return false;
    return null;
  }
  const rangeFrac = (el) => {
    const max = Number(el && el.max), v = Number(el && el.value);
    return Number.isFinite(max) && max > 0 && Number.isFinite(v) ? clamp(v / max, 0, 1) : null;
  };
  // Native value setter + input/change so React-controlled inputs notice the change.
  function setRange(el, frac, view = globalThis) {
    const max = Number(el && el.max);
    if (!el || !Number.isFinite(max) || max <= 0) return false;
    const min = Number(el.min) || 0;
    const value = String(Math.round(min + clamp(frac, 0, 1) * (max - min)));
    try {
      const desc = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, 'value');
      if (desc && desc.set) desc.set.call(el, value); else el.value = value;
      el.dispatchEvent(new view.Event('input', { bubbles: true }));
      el.dispatchEvent(new view.Event('change', { bubbles: true }));
      return true;
    } catch { return false; }
  }
  const adShowing = () => !!q(SELECTORS.ad) || /^advertisement\b/i.test(String(doc.title || '')) || label(q(SELECTORS.title)) === 'advertisement'
    || text(SELECTORS.title).toLowerCase() === 'advertisement';

  // ---- cached hooked-element snapshot (getState must be synchronous) ----
  let snap = null;
  async function refresh() {
    const r = await bridge.call('media', 'snapshot');
    snap = r.ok && r.result && typeof r.result === 'object' ? r.result : null;
    PR.requestPush();
  }

  function timing() {
    const ui = rangeFrac(q(SELECTORS.progress));
    let duration = snap && snap.duration > 0 ? snap.duration : parseClock(text(SELECTORS.durationText)) || 0;
    let time = snap ? snap.time : null;
    if (time === null) { const p = parseClock(text(SELECTORS.position)); time = p !== null ? p : (ui !== null && duration ? ui * duration : 0); }
    return { time, duration };
  }

  function getState() {
    const st = { canNext: false, canPrev: false, canSkipAd: false, adPlaying: false };
    const next = q(SELECTORS.next), prev = q(SELECTORS.prev);
    st.canNext = !!next && !isDisabled(next);
    st.canPrev = !!prev && !isDisabled(prev);
    const ad = adShowing();
    st.adPlaying = ad; st.adShowing = ad;
    const ui = playingFromUi();
    if (ui !== null) st.playing = ui; else if (snap) st.playing = !snap.paused;
    const { time, duration } = timing();
    st.currentTime = Math.round(time * 10) / 10; st.duration = Math.round(duration * 10) / 10; st.live = false;
    const vf = rangeFrac(q(SELECTORS.volume));
    if (vf !== null) st.volume = Math.round(vf * 100) / 100; else if (snap) st.volume = Math.round(snap.volume * 100) / 100;
    const ml = label(q(SELECTORS.mute));
    if (ml.startsWith('unmute')) st.muted = true; else if (ml.startsWith('mute')) st.muted = false; else if (snap) st.muted = !!snap.muted;
    st.rate = 1;
    const title = text(SELECTORS.title);
    if (title) { st.title = title.slice(0, 160); st.artist = text(SELECTORS.artist).slice(0, 100); }
    else if (doc.title && !/^spotify\b/i.test(doc.title)) {
      const m = /^(.*?)\s+[•·-]\s+(.*)$/.exec(doc.title); // "Song • Artist"
      st.title = (m ? m[1] : doc.title).slice(0, 160); st.artist = m ? m[2].slice(0, 100) : '';
    }
    return st;
  }

  // ---- actions ----
  const generic = (name, args, el) => (el && PR.media.GENERIC[name] ? PR.media.GENERIC[name](el, args) : null);
  // UI first (try), then the hooked element (bridge), then generic; fallbacks are marked info:'fallback'.
  async function withFallback(name, ui, method, margs, args, el) {
    if (ui && ui()) { log(name, 'path=ui'); return ok(); }
    if (method) { const r = await bridge.call('media', method, margs); if (r.ok) { log(name, 'ui failed; path=bridge'); return ok('fallback'); } }
    const g = generic(name, args, el);
    log(name, 'ui/bridge failed;', g ? 'path=generic fallback' : 'path=none');
    if (!g) return fail('unsupported', 'no_target');
    const out = await g;
    return out.ok ? ok('fallback') : out;
  }
  const clickBtn = (list) => { const b = q(list); if (!b || isDisabled(b)) return false; b.click(); return true; };
  const wantPlay = (want) => () => {
    const cur = playingFromUi();
    if (cur === want) return true; // already in the requested state
    return clickBtn(SELECTORS.playpause);
  };
  const seekUi = (compute) => () => {
    const el = q(SELECTORS.progress);
    const { time, duration } = timing();
    if (!el || !duration) return false;
    return setRange(el, clamp(compute(time), 0, duration) / duration);
  };
  const volUi = (compute) => () => {
    const el = q(SELECTORS.volume);
    const cur = rangeFrac(el);
    if (!el || cur === null) return false;
    return setRange(el, clamp(compute(cur), 0, 1));
  };
  const nav = (list) => async () => {
    const b = q(list);
    if (!b || isDisabled(b)) return fail('unsupported', 'no_target');
    b.click();
    return ok();
  };

  const actions = {
    toggle: (a, el) => withFallback('toggle', () => clickBtn(SELECTORS.playpause), snap ? (snap.paused ? 'play' : 'pause') : null, [], a, el),
    play: (a, el) => withFallback('play', wantPlay(true), 'play', [], a, el),
    pause: (a, el) => withFallback('pause', wantPlay(false), 'pause', [], a, el),
    seekBy: (a, el) => (adShowing() ? Promise.resolve(fail('unsupported', 'ad_showing')) : withFallback('seekBy', seekUi((t) => t + a.seconds), 'seekBy', [a.seconds], a, el)), // R10: no seeking during ads
    seekTo: (a, el) => (adShowing() ? Promise.resolve(fail('unsupported', 'ad_showing')) : withFallback('seekTo', seekUi(() => a.seconds), 'seekTo', [a.seconds], a, el)),
    volumeSet: (a, el) => withFallback('volumeSet', volUi(() => a.value), 'volumeSet', [a.value], a, el),
    volumeBy: (a, el) => withFallback('volumeBy', volUi((c) => c + a.delta), snap ? 'volumeSet' : null,
      snap ? [clamp(snap.volume + a.delta, 0, 1)] : [], a, el),
    muteToggle: (a, el) => withFallback('muteToggle', () => clickBtn(SELECTORS.mute), 'muteToggle', [], a, el),
    rateBy: () => Promise.resolve(fail('unsupported')),
    rateSet: () => Promise.resolve(fail('unsupported')),
    skipAd: () => Promise.resolve(fail('unsupported', 'not_skippable')), // Spotify ads are not skippable from the player
    next: () => nav(SELECTORS.next)(),
    prev: () => nav(SELECTORS.prev)(),
  };

  PR.media.registerAdapter({
    id: 'spotify', priority: 10,
    match: () => String(globalThis.location && globalThis.location.hostname) === 'open.spotify.com' && (!!q(SELECTORS.playpause) || !!snap),
    getState, actions,
  });
  PR.spotify = { SELECTORS, createBridge, parseClock, setRange, getState, refresh, adShowing };

  ['play', 'pause', 'loadedmetadata'].forEach((t) => { try { doc.addEventListener(t, refresh, true); } catch { /* no document */ } });
  refresh();
  const tick = setInterval(() => {
    let alive = false;
    try { alive = !!globalThis.chrome.runtime.id; } catch { alive = false; }
    if (!alive) { clearInterval(tick); return; }
    refresh();
  }, 1500);
})();
